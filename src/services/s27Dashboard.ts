import { query, withTransaction } from '../db/pool.js';
import { config } from '../config.js';
import { toHKString } from '../lib/time.js';
import {
  buildAdjSstSummary,
  isExcludedS27Buyer,
  S27_EXCLUDED_BUYER_SQL_NOT,
  type S27BuyerRow,
  type S27ParsedWorkbook,
  type S27SummaryJson,
} from '../lib/s27Xlsx.js';

export interface S27BatchMeta {
  id: string;
  report_date: string;
  period_label: string;
  recent_3m_label: string;
  source_filename: string;
  total_sku: number;
  active_sku: number;
  ideal_min: number;
  ideal_max: number;
  cut_count: number;
  ann_sales: number;
  ann_gp: number;
  gp_pct: number | null;
  stock_cost: number;
  gmroi: number | null;
  shop_gmroi: number | null;
  p1_count: number;
  p2_count: number;
  prob_stock: number;
  sick_core_count: number;
  po_alert_sku: number;
  po_alert_qty: number;
  has_details: boolean;
  uploaded_by: string;
  created_at: string;
  updated_at: string;
}

export interface S27TrendPoint {
  report_date: string;
  active_sku: number;
  ideal_min: number;
  ideal_max: number;
  cut_count: number;
  gmroi: number | null;
  shop_gmroi: number | null;
  gp_pct: number | null;
  ann_sales: number;
  ann_gp: number;
  stock_cost: number;
  p1_count: number;
  p2_count: number;
  prob_stock: number;
  sick_core_count: number;
  po_alert_sku: number;
  po_alert_qty: number;
  adjSstGmroi?: Record<string, number | null>;
  cateGmroi?: Record<string, number | null>;
  buyerGmroi?: Record<string, number | null>;
}

export interface S27ParetoPoint {
  skuPct: number;
  skuCount: number;
  salesPct: number;
  stockPct: number;
}

export interface S27StockHealthRow {
  label: string;
  healthy: number;
  sick: number;
  optimize: number;
  cut: number;
  other: number;
  total: number;
}

export interface S27OverviewCharts {
  pareto: {
    activeSku: number;
    idealMax: number;
    cutCount: number;
    cutPct: number;
    cutSalesPct: number;
    cutStockPct: number;
    points: S27ParetoPoint[];
  } | null;
  stockHealthByCate: S27StockHealthRow[];
  stockHealthByBuyer: S27StockHealthRow[];
}

export interface S27SkuRow {
  sku: string;
  brand: string;
  desc_text: string;
  buyer: string;
  is_pl: boolean;
  mch1: string;
  mch2: string;
  tier: string;
  quadrant: string;
  prob_level: string;
  score: number | null;
  main_prob: string;
  alert_tag: string;
  sales_12m: number | null;
  gp_12m: number | null;
  gp_pct: number | null;
  stock_cost: number | null;
  gmroi: number | null;
  shop_gmroi: number | null;
  po_qty: number;
  blocked_qty: number;
  turndays: number | null;
  extra_json: Record<string, unknown>;
}

function toNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function mapBatchRow(r: Record<string, unknown>): S27BatchMeta {
  return {
    id: String(r.id),
    report_date: String(r.report_date).slice(0, 10),
    period_label: String(r.period_label ?? ''),
    recent_3m_label: String(r.recent_3m_label ?? ''),
    source_filename: String(r.source_filename ?? ''),
    total_sku: Number(r.total_sku ?? 0),
    active_sku: Number(r.active_sku ?? 0),
    ideal_min: Number(r.ideal_min ?? 0),
    ideal_max: Number(r.ideal_max ?? 0),
    cut_count: Number(r.cut_count ?? 0),
    ann_sales: toNum(r.ann_sales) ?? 0,
    ann_gp: toNum(r.ann_gp) ?? 0,
    gp_pct: toNum(r.gp_pct),
    stock_cost: toNum(r.stock_cost) ?? 0,
    gmroi: toNum(r.gmroi),
    shop_gmroi: toNum(r.shop_gmroi),
    p1_count: Number(r.p1_count ?? 0),
    p2_count: Number(r.p2_count ?? 0),
    prob_stock: toNum(r.prob_stock) ?? 0,
    sick_core_count: Number(r.sick_core_count ?? 0),
    po_alert_sku: Number(r.po_alert_sku ?? 0),
    po_alert_qty: Number(r.po_alert_qty ?? 0),
    has_details: Boolean(r.has_details),
    uploaded_by: String(r.uploaded_by ?? 'admin'),
    // timestamptz → 香港時間字串（"YYYY-MM-DD HH:MM:SS"），避免前端直接切割 ISO/UTC 字串
    created_at: r.created_at ? toHKString(r.created_at as Date | string) : '',
    updated_at: r.updated_at ? toHKString(r.updated_at as Date | string) : '',
  };
}

function mapSkuRow(r: Record<string, unknown>): S27SkuRow {
  return {
    sku: String(r.sku),
    brand: String(r.brand ?? ''),
    desc_text: String(r.desc_text ?? ''),
    buyer: String(r.buyer ?? ''),
    is_pl: Boolean(r.is_pl),
    mch1: String(r.mch1 ?? ''),
    mch2: String(r.mch2 ?? ''),
    tier: String(r.tier ?? ''),
    quadrant: String(r.quadrant ?? ''),
    prob_level: String(r.prob_level ?? ''),
    score: toNum(r.score),
    main_prob: String(r.main_prob ?? ''),
    alert_tag: String(r.alert_tag ?? ''),
    sales_12m: toNum(r.sales_12m),
    gp_12m: toNum(r.gp_12m),
    gp_pct: toNum(r.gp_pct),
    stock_cost: toNum(r.stock_cost),
    gmroi: toNum(r.gmroi),
    shop_gmroi: toNum(r.shop_gmroi),
    po_qty: Number(r.po_qty ?? 0),
    blocked_qty: Number(r.blocked_qty ?? 0),
    turndays: toNum(r.turndays),
    extra_json: (r.extra_json && typeof r.extra_json === 'object' ? r.extra_json : {}) as Record<string, unknown>,
  };
}

/**
 * Atomically imports (or replaces same report_date) an S27 weekly batch + all SKU rows,
 * then prunes s27_sku_details older than the configured retention window while keeping
 * all s27_batches summary snapshots permanently for weekly trend charts.
 */
export async function importS27Batch(input: {
  parsed: S27ParsedWorkbook;
  reportDate: string;
  sourceFilename: string;
  uploadedBy: string;
}): Promise<{ batch: S27BatchMeta; replaced: boolean; skuCount: number }> {
  const { parsed, reportDate, sourceFilename, uploadedBy } = input;
  const k = parsed.kpis;

  return withTransaction(async (client) => {
    const existing = await client.query<{ id: string }>(
      'SELECT id FROM s27_batches WHERE report_date = $1::date',
      [reportDate],
    );
    const replaced = existing.rows.length > 0;
    let batchId: string;

    if (replaced) {
      batchId = existing.rows[0]!.id;
      await client.query('DELETE FROM s27_sku_details WHERE batch_id = $1', [batchId]);
      await client.query(
        `UPDATE s27_batches
            SET period_label = $2,
                recent_3m_label = $3,
                source_filename = $4,
                total_sku = $5,
                active_sku = $6,
                ideal_min = $7,
                ideal_max = $8,
                cut_count = $9,
                ann_sales = $10,
                ann_gp = $11,
                gp_pct = $12,
                stock_cost = $13,
                gmroi = $14,
                shop_gmroi = $15,
                p1_count = $16,
                p2_count = $17,
                prob_stock = $18,
                sick_core_count = $19,
                po_alert_sku = $20,
                po_alert_qty = $21,
                has_details = true,
                summary_json = $22::jsonb,
                uploaded_by = $23,
                updated_at = now()
          WHERE id = $1`,
        [
          batchId,
          parsed.periodLabel,
          parsed.recent3mLabel,
          sourceFilename,
          k.totalSku,
          k.activeSku,
          k.idealMin,
          k.idealMax,
          k.cutCount,
          k.annSales,
          k.annGp,
          k.gpPct,
          k.stockCost,
          k.gmroi,
          k.shopGmroi,
          k.p1Count,
          k.p2Count,
          k.probStock,
          k.sickCoreCount,
          k.poAlertSku,
          k.poAlertQty,
          JSON.stringify(parsed.summary),
          uploadedBy,
        ],
      );
    } else {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO s27_batches (
           report_date, period_label, recent_3m_label, source_filename,
           total_sku, active_sku, ideal_min, ideal_max, cut_count,
           ann_sales, ann_gp, gp_pct, stock_cost, gmroi, shop_gmroi,
           p1_count, p2_count, prob_stock, sick_core_count, po_alert_sku, po_alert_qty,
           has_details, summary_json, uploaded_by
         ) VALUES (
           $1::date, $2, $3, $4,
           $5, $6, $7, $8, $9,
           $10, $11, $12, $13, $14, $15,
           $16, $17, $18, $19, $20, $21,
           true, $22::jsonb, $23
         ) RETURNING id`,
        [
          reportDate,
          parsed.periodLabel,
          parsed.recent3mLabel,
          sourceFilename,
          k.totalSku,
          k.activeSku,
          k.idealMin,
          k.idealMax,
          k.cutCount,
          k.annSales,
          k.annGp,
          k.gpPct,
          k.stockCost,
          k.gmroi,
          k.shopGmroi,
          k.p1Count,
          k.p2Count,
          k.probStock,
          k.sickCoreCount,
          k.poAlertSku,
          k.poAlertQty,
          JSON.stringify(parsed.summary),
          uploadedBy,
        ],
      );
      batchId = ins.rows[0]!.id;
    }

    // Chunked multi-row INSERT (400 rows per statement => ~24 round-trips for 9,643 SKUs)
    await insertSkuChunks(client, batchId, parsed.skus);

    // Prune SKU details beyond retention window (keep s27_batches summaries forever)
    const keep = config.s27DetailRetentionWeeks;
    const oldBatches = await client.query<{ id: string }>(
      `SELECT id FROM s27_batches
        WHERE has_details = true
        ORDER BY report_date DESC
        OFFSET $1`,
      [keep],
    );
    if (oldBatches.rows.length > 0) {
      const oldIds = oldBatches.rows.map((r) => r.id);
      await client.query('DELETE FROM s27_sku_details WHERE batch_id = ANY($1::uuid[])', [oldIds]);
      await client.query('UPDATE s27_batches SET has_details = false WHERE id = ANY($1::uuid[])', [oldIds]);
    }

    const saved = await client.query<Record<string, unknown>>(
      `SELECT id, report_date::text, period_label, recent_3m_label, source_filename,
              total_sku, active_sku, ideal_min, ideal_max, cut_count,
              ann_sales, ann_gp, gp_pct, stock_cost, gmroi, shop_gmroi,
              p1_count, p2_count, prob_stock, sick_core_count, po_alert_sku, po_alert_qty,
              has_details, uploaded_by, created_at, updated_at
         FROM s27_batches WHERE id = $1`,
      [batchId],
    );

    return {
      batch: mapBatchRow(saved.rows[0]!),
      replaced,
      skuCount: parsed.skus.length,
    };
  });
}

async function insertSkuChunks(
  client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  batchId: string,
  skus: S27ParsedWorkbook['skus'],
): Promise<void> {
  const CHUNK = 400;
  const COLS = 24;
  for (let i = 0; i < skus.length; i += CHUNK) {
    const slice = skus.slice(i, i + CHUNK);
    const values: unknown[] = [];
    const placeholders: string[] = [];
    slice.forEach((s, rowIdx) => {
      const b = rowIdx * COLS;
      placeholders.push(
        `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10},$${b + 11},$${b + 12},$${b + 13},$${b + 14},$${b + 15},$${b + 16},$${b + 17},$${b + 18},$${b + 19},$${b + 20},$${b + 21},$${b + 22},$${b + 23},$${b + 24}::jsonb)`,
      );
      values.push(
        batchId,
        s.sku,
        s.brand,
        s.desc_text,
        s.buyer,
        s.is_pl,
        s.mch1,
        s.mch2,
        s.tier,
        s.quadrant,
        s.prob_level,
        s.score,
        s.main_prob,
        s.alert_tag,
        s.sales_12m,
        s.gp_12m,
        s.gp_pct,
        s.stock_cost,
        s.gmroi,
        s.shop_gmroi,
        s.po_qty,
        s.blocked_qty,
        s.turndays,
        JSON.stringify(s.extra_json),
      );
    });
    await client.query(
      `INSERT INTO s27_sku_details (
         batch_id, sku, brand, desc_text, buyer, is_pl,
         mch1, mch2, tier, quadrant, prob_level, score,
         main_prob, alert_tag, sales_12m, gp_12m, gp_pct,
         stock_cost, gmroi, shop_gmroi, po_qty, blocked_qty, turndays, extra_json
       ) VALUES ${placeholders.join(',')}`,
      values,
    );
  }
}

export async function listS27Batches(): Promise<S27BatchMeta[]> {
  const res = await query<Record<string, unknown>>(
    `SELECT id, report_date::text, period_label, recent_3m_label, source_filename,
            total_sku, active_sku, ideal_min, ideal_max, cut_count,
            ann_sales, ann_gp, gp_pct, stock_cost, gmroi, shop_gmroi,
            p1_count, p2_count, prob_stock, sick_core_count, po_alert_sku, po_alert_qty,
            has_details, uploaded_by, created_at, updated_at
       FROM s27_batches
      ORDER BY report_date DESC`,
  );
  return res.rows.map(mapBatchRow);
}

export async function deleteS27Batch(id: string): Promise<boolean> {
  const res = await query<{ id: string }>('DELETE FROM s27_batches WHERE id = $1 RETURNING id', [id]);
  return res.rows.length > 0;
}

export async function getS27Overview(reportDate?: string): Promise<{
  batches: S27BatchMeta[];
  trend: S27TrendPoint[];
  selected: S27BatchMeta | null;
  previous: S27BatchMeta | null;
  summary: S27SummaryJson | null;
  charts: S27OverviewCharts;
}> {
  const emptyCharts: S27OverviewCharts = {
    pareto: null,
    stockHealthByCate: [],
    stockHealthByBuyer: [],
  };
  const batches = await listS27Batches();
  if (batches.length === 0) {
    return { batches: [], trend: [], selected: null, previous: null, summary: null, charts: emptyCharts };
  }

  const selectedIdx = reportDate
    ? Math.max(0, batches.findIndex((b) => b.report_date === reportDate))
    : 0;
  const selected = batches[selectedIdx] ?? batches[0]!;
  const previous = batches[selectedIdx + 1] ?? null;

  const sumRes = await query<{ summary_json: S27SummaryJson }>(
    'SELECT summary_json FROM s27_batches WHERE id = $1',
    [selected.id],
  );
  const summary = sumRes.rows[0]?.summary_json ?? null;

  if (summary) {
    if (!summary.adjSst || summary.adjSst.length === 0) {
      summary.adjSst = buildAdjSstSummary(summary.sstSummary || []);
    }
    if ((!summary.buyers || summary.buyers.length === 0) && selected.has_details) {
      const bRes = await query<{
        buyer: string;
        active_sku: string;
        core_sku: string;
        lt_sku: string;
        lt_stock: string;
        p1: string;
        p2: string;
        prob_stock: string;
        sales_12m: string;
        gp_12m: string;
        stock_cost: string;
        shop_stock: string;
      }>(
        `SELECT buyer,
                count(*) FILTER (WHERE tier NOT IN ('休眠主檔 (無銷無貨無單)', '非活躍／待清 (Discontinued/Pending)') AND tier NOT LIKE '非活躍%')::text AS active_sku,
                count(*) FILTER (WHERE tier = '核心保留')::text AS core_sku,
                count(*) FILTER (WHERE tier = '長尾精簡候選')::text AS lt_sku,
                COALESCE(sum(stock_cost) FILTER (WHERE tier = '長尾精簡候選'), 0)::text AS lt_stock,
                count(*) FILTER (WHERE prob_level = 'P1 嚴重')::text AS p1,
                count(*) FILTER (WHERE prob_level = 'P2 優先')::text AS p2,
                COALESCE(sum(stock_cost) FILTER (WHERE prob_level IN ('P1 嚴重', 'P2 優先')), 0)::text AS prob_stock,
                COALESCE(sum(sales_12m), 0)::text AS sales_12m,
                COALESCE(sum(gp_12m), 0)::text AS gp_12m,
                COALESCE(sum(stock_cost), 0)::text AS stock_cost,
                COALESCE(sum(NULLIF(extra_json->>'shopStock', '')::numeric), 0)::text AS shop_stock
           FROM s27_sku_details
          WHERE batch_id = $1 AND buyer <> '' AND ${S27_EXCLUDED_BUYER_SQL_NOT}
          GROUP BY buyer
          ORDER BY sum(sales_12m) DESC NULLS LAST`,
        [selected.id],
      );
      summary.buyers = bRes.rows.map((r): S27BuyerRow => {
        const activeSku = Number(r.active_sku);
        const ltSku = Number(r.lt_sku);
        const sales12m = Number(r.sales_12m);
        const gp12m = Number(r.gp_12m);
        const stockCost = Number(r.stock_cost);
        const shopStock = Number(r.shop_stock);
        return {
          buyer: r.buyer,
          activeSku,
          coreSku: Number(r.core_sku),
          longTailSku: ltSku,
          longTailPct: activeSku > 0 ? Math.round((ltSku / activeSku) * 10000) / 10000 : null,
          longTailStock: Number(r.lt_stock),
          p1: Number(r.p1),
          p2: Number(r.p2),
          probStock: Number(r.prob_stock),
          sales12m,
          gp12m,
          gpPct: sales12m > 0 ? Math.round((gp12m / sales12m) * 10000) / 10000 : null,
          stockCost,
          gmroi: stockCost > 0 ? Math.round((gp12m / stockCost) * 100) / 100 : null,
          shopGmroi: shopStock > 0 ? Math.round((gp12m / shopStock) * 100) / 100 : null,
        };
      });
    }
    if (summary.buyers) {
      summary.buyers = summary.buyers.filter((b) => !isExcludedS27Buyer(b.buyer));
    }
  }

  const trendBatches = [...batches].reverse().slice(-26);
  const trendIds = trendBatches.map((b) => b.id);
  const trendSummaryRes = await query<{ id: string; summary_json: S27SummaryJson }>(
    'SELECT id, summary_json FROM s27_batches WHERE id = ANY($1::uuid[])',
    [trendIds],
  );
  const summaryById = new Map<string, S27SummaryJson>();
  for (const row of trendSummaryRes.rows) {
    summaryById.set(row.id, row.summary_json);
  }

  // Backfill buyer GMROI for any trend batch that has details but no stored buyers array yet
  const needBuyerIds = trendBatches
    .filter((b) => b.has_details && !(summaryById.get(b.id)?.buyers?.length))
    .map((b) => b.id);
  const buyerGmroiByBatch = new Map<string, Record<string, number | null>>();
  if (needBuyerIds.length > 0) {
    const bTrendRes = await query<{
      batch_id: string;
      buyer: string;
      gp_12m: string;
      stock_cost: string;
    }>(
      `SELECT batch_id::text,
              buyer,
              COALESCE(sum(gp_12m), 0)::text AS gp_12m,
              COALESCE(sum(stock_cost), 0)::text AS stock_cost
         FROM s27_sku_details
        WHERE batch_id = ANY($1::uuid[]) AND buyer <> '' AND ${S27_EXCLUDED_BUYER_SQL_NOT}
        GROUP BY batch_id, buyer`,
      [needBuyerIds],
    );
    for (const r of bTrendRes.rows) {
      const map = buyerGmroiByBatch.get(r.batch_id) ?? {};
      const gp = Number(r.gp_12m);
      const st = Number(r.stock_cost);
      map[r.buyer] = st > 0 ? Math.round((gp / st) * 100) / 100 : null;
      buyerGmroiByBatch.set(r.batch_id, map);
    }
  }

  const trend: S27TrendPoint[] = trendBatches.map((b) => {
    const bSum = summaryById.get(b.id);
    const adjList = bSum?.adjSst?.length ? bSum.adjSst : buildAdjSstSummary(bSum?.sstSummary || []);
    const adjSstGmroi: Record<string, number | null> = {};
    for (const a of adjList) adjSstGmroi[a.adjSst] = a.gmroi;

    const cateGmroi: Record<string, number | null> = {};
    for (const c of bSum?.cates || []) {
      if (c.mch1 && c.mch1 !== '總計') cateGmroi[c.mch1] = c.gmroi;
    }

    let buyerGmroi: Record<string, number | null> = {};
    if (bSum?.buyers?.length) {
      for (const by of bSum.buyers) {
        if (!isExcludedS27Buyer(by.buyer)) {
          buyerGmroi[by.buyer] = by.gmroi;
        }
      }
    } else if (buyerGmroiByBatch.has(b.id)) {
      buyerGmroi = buyerGmroiByBatch.get(b.id)!;
    }

    return {
      report_date: b.report_date,
      active_sku: b.active_sku,
      ideal_min: b.ideal_min,
      ideal_max: b.ideal_max,
      cut_count: b.cut_count,
      gmroi: b.gmroi,
      shop_gmroi: b.shop_gmroi,
      gp_pct: b.gp_pct,
      ann_sales: b.ann_sales,
      ann_gp: b.ann_gp,
      stock_cost: b.stock_cost,
      p1_count: b.p1_count,
      p2_count: b.p2_count,
      prob_stock: b.prob_stock,
      sick_core_count: b.sick_core_count,
      po_alert_sku: b.po_alert_sku,
      po_alert_qty: b.po_alert_qty,
      adjSstGmroi,
      cateGmroi,
      buyerGmroi,
    };
  });

  let charts: S27OverviewCharts = emptyCharts;
  if (selected.has_details) {
    const keepCount = Math.max(1, selected.active_sku - selected.cut_count);
    const [paretoRes, cateHealthRes, buyerHealthRes] = await Promise.all([
      query<{
        rn: number;
        total_n: number;
        cum_s: string;
        tot_s: string;
        cum_st: string;
        tot_st: string;
      }>(
        `WITH ranked AS (
           SELECT
             ROW_NUMBER() OVER (ORDER BY COALESCE(sales_12m, 0) DESC, sku ASC) AS rn,
             COUNT(*) OVER () AS total_n,
             GREATEST(COALESCE(sales_12m, 0), 0) AS s,
             GREATEST(COALESCE(stock_cost, 0), 0) AS st
           FROM s27_sku_details
           WHERE batch_id = $1
             AND tier NOT IN ('休眠主檔 (無銷無貨無單)', '非活躍／待清 (Discontinued/Pending)')
             AND tier NOT LIKE '非活躍%'
             AND ${S27_EXCLUDED_BUYER_SQL_NOT}
         ),
         cum AS (
           SELECT
             rn,
             total_n,
             SUM(s) OVER (ORDER BY rn) AS cum_s,
             SUM(s) OVER () AS tot_s,
             SUM(st) OVER (ORDER BY rn) AS cum_st,
             SUM(st) OVER () AS tot_st
           FROM ranked
         )
         SELECT rn::int, total_n::int, cum_s::text, tot_s::text, cum_st::text, tot_st::text
         FROM cum
         WHERE rn = total_n
            OR rn = $2
            OR (total_n >= 20 AND rn % GREATEST(1, (total_n / 20)) = 0)
            OR total_n < 20
         ORDER BY rn ASC`,
        [selected.id, keepCount],
      ),
      query<{
        label: string;
        healthy: string;
        sick: string;
        optimize: string;
        cut: string;
        other: string;
        total: string;
      }>(
        `SELECT mch1 AS label,
                COALESCE(SUM(stock_cost) FILTER (WHERE quadrant ILIKE '%健康主力%'), 0)::text AS healthy,
                COALESCE(SUM(stock_cost) FILTER (WHERE quadrant ILIKE '%帶病主力%'), 0)::text AS sick,
                COALESCE(SUM(stock_cost) FILTER (WHERE quadrant ILIKE '%優化調整%'), 0)::text AS optimize,
                COALESCE(SUM(stock_cost) FILTER (WHERE quadrant ILIKE '%立即停單清貨%'), 0)::text AS cut,
                COALESCE(SUM(stock_cost) FILTER (WHERE quadrant NOT ILIKE '%健康主力%' AND quadrant NOT ILIKE '%帶病主力%' AND quadrant NOT ILIKE '%優化調整%' AND quadrant NOT ILIKE '%立即停單清貨%'), 0)::text AS other,
                COALESCE(SUM(stock_cost), 0)::text AS total
           FROM s27_sku_details
          WHERE batch_id = $1 AND mch1 <> '' AND ${S27_EXCLUDED_BUYER_SQL_NOT}
          GROUP BY mch1
          ORDER BY SUM(stock_cost) DESC NULLS LAST`,
        [selected.id],
      ),
      query<{
        label: string;
        healthy: string;
        sick: string;
        optimize: string;
        cut: string;
        other: string;
        total: string;
      }>(
        `SELECT buyer AS label,
                COALESCE(SUM(stock_cost) FILTER (WHERE quadrant ILIKE '%健康主力%'), 0)::text AS healthy,
                COALESCE(SUM(stock_cost) FILTER (WHERE quadrant ILIKE '%帶病主力%'), 0)::text AS sick,
                COALESCE(SUM(stock_cost) FILTER (WHERE quadrant ILIKE '%優化調整%'), 0)::text AS optimize,
                COALESCE(SUM(stock_cost) FILTER (WHERE quadrant ILIKE '%立即停單清貨%'), 0)::text AS cut,
                COALESCE(SUM(stock_cost) FILTER (WHERE quadrant NOT ILIKE '%健康主力%' AND quadrant NOT ILIKE '%帶病主力%' AND quadrant NOT ILIKE '%優化調整%' AND quadrant NOT ILIKE '%立即停單清貨%'), 0)::text AS other,
                COALESCE(SUM(stock_cost), 0)::text AS total
           FROM s27_sku_details
          WHERE batch_id = $1 AND buyer <> '' AND ${S27_EXCLUDED_BUYER_SQL_NOT}
          GROUP BY buyer
          ORDER BY SUM(stock_cost) DESC NULLS LAST`,
        [selected.id],
      ),
    ]);

    let pareto: S27OverviewCharts['pareto'] = null;
    if (paretoRes.rows.length > 0) {
      const totalN = paretoRes.rows[0]!.total_n;
      const totS = Number(paretoRes.rows[0]!.tot_s) || 0;
      const totSt = Number(paretoRes.rows[0]!.tot_st) || 0;
      const points: S27ParetoPoint[] = [{ skuPct: 0, skuCount: 0, salesPct: 0, stockPct: 0 }];
      let keepSalesPct = 100;
      let keepStockPct = 100;
      for (const r of paretoRes.rows) {
        const skuPct = totalN > 0 ? Math.round((r.rn / totalN) * 1000) / 10 : 0;
        const salesPct = totS > 0 ? Math.round((Number(r.cum_s) / totS) * 1000) / 10 : 0;
        const stockPct = totSt > 0 ? Math.round((Number(r.cum_st) / totSt) * 1000) / 10 : 0;
        points.push({ skuPct, skuCount: r.rn, salesPct, stockPct });
        if (r.rn === keepCount) {
          keepSalesPct = salesPct;
          keepStockPct = stockPct;
        }
      }
      const effCut = Math.max(0, Math.min(totalN, selected.cut_count));
      const cutPct = totalN > 0 ? Math.round((effCut / totalN) * 1000) / 10 : 0;
      pareto = {
        activeSku: totalN,
        idealMax: selected.ideal_max,
        cutCount: effCut,
        cutPct,
        cutSalesPct: Math.max(0, Math.round((100 - keepSalesPct) * 10) / 10),
        cutStockPct: Math.max(0, Math.round((100 - keepStockPct) * 10) / 10),
        points,
      };
    }

    const mapHealth = (r: {
      label: string;
      healthy: string;
      sick: string;
      optimize: string;
      cut: string;
      other: string;
      total: string;
    }): S27StockHealthRow => ({
      label: r.label,
      healthy: Number(r.healthy) || 0,
      sick: Number(r.sick) || 0,
      optimize: Number(r.optimize) || 0,
      cut: Number(r.cut) || 0,
      other: Number(r.other) || 0,
      total: Number(r.total) || 0,
    });

    charts = {
      pareto,
      stockHealthByCate: cateHealthRes.rows.map(mapHealth),
      stockHealthByBuyer: buyerHealthRes.rows.map(mapHealth),
    };
  }

  return { batches, trend, selected, previous, summary, charts };
}

export interface S27SkuQuery {
  reportDate?: string;
  q?: string;
  mch1?: string;
  buyer?: string;
  adjSst?: string;
  probLevel?: string;
  quadrant?: string;
  tier?: string;
  alert?: string;
  isPl?: string;
  sort?: string;
  page?: number;
  pageSize?: number;
}

function appendSkuFilterClauses(clauses: string[], params: unknown[], filters: S27SkuQuery): void {
  clauses.push(S27_EXCLUDED_BUYER_SQL_NOT);
  if (filters.mch1) {
    params.push(filters.mch1);
    clauses.push(`mch1 = $${params.length}`);
  }
  if (filters.buyer) {
    params.push(filters.buyer);
    clauses.push(`buyer = $${params.length}`);
  }
  if (filters.adjSst) {
    const prefix = filters.adjSst.slice(0, 2);
    if (/^\d{2}$/.test(prefix)) {
      params.push(`${prefix}%`);
      clauses.push(`extra_json->>'sst' LIKE $${params.length}`);
    }
  }
  if (filters.probLevel) {
    params.push(filters.probLevel);
    clauses.push(`prob_level = $${params.length}`);
  }
  if (filters.quadrant) {
    params.push(`%${filters.quadrant}%`);
    clauses.push(`quadrant ILIKE $${params.length}`);
  }
  if (filters.tier) {
    params.push(`%${filters.tier}%`);
    clauses.push(`tier ILIKE $${params.length}`);
  }
  if (filters.alert) {
    params.push(`%${filters.alert}%`);
    clauses.push(`(alert_tag ILIKE $${params.length} OR main_prob ILIKE $${params.length})`);
  }
  if (filters.isPl === 'true' || filters.isPl === 'false') {
    params.push(filters.isPl === 'true');
    clauses.push(`is_pl = $${params.length}`);
  }
  if (filters.q && filters.q.trim()) {
    params.push(`%${filters.q.trim()}%`);
    const p = `$${params.length}`;
    clauses.push(
      `(sku ILIKE ${p} OR brand ILIKE ${p} OR desc_text ILIKE ${p} OR buyer ILIKE ${p} OR mch2 ILIKE ${p} OR main_prob ILIKE ${p})`,
    );
  }
}

function buildSkuWhere(batchId: string, filters: S27SkuQuery): { whereSql: string; params: unknown[] } {
  const clauses: string[] = ['batch_id = $1'];
  const params: unknown[] = [batchId];
  appendSkuFilterClauses(clauses, params, filters);
  return { whereSql: clauses.join(' AND '), params };
}

function resolveSkuOrder(sort?: string): string {
  switch (sort) {
    case 'sku_asc':
      return 'sku ASC';
    case 'sku_desc':
      return 'sku DESC';
    case 'brand_asc':
      return 'brand ASC, stock_cost DESC NULLS LAST';
    case 'brand_desc':
      return 'brand DESC, stock_cost DESC NULLS LAST';
    case 'mch1_asc':
      return 'mch1 ASC, stock_cost DESC NULLS LAST';
    case 'mch1_desc':
      return 'mch1 DESC, stock_cost DESC NULLS LAST';
    case 'tier_asc':
      return 'tier ASC, stock_cost DESC NULLS LAST';
    case 'tier_desc':
      return 'tier DESC, stock_cost DESC NULLS LAST';
    case 'prob_asc':
      return 'prob_level ASC, score DESC NULLS LAST';
    case 'prob_desc':
      return 'prob_level DESC, score DESC NULLS LAST';
    case 'sales_asc':
      return 'sales_12m ASC NULLS LAST, sku ASC';
    case 'sales_desc':
      return 'sales_12m DESC NULLS LAST, sku ASC';
    case 'gp_pct_asc':
      return 'gp_pct ASC NULLS LAST, stock_cost DESC NULLS LAST';
    case 'gp_pct_desc':
      return 'gp_pct DESC NULLS LAST, sales_12m DESC NULLS LAST';
    case 'gmroi_asc':
      return 'gmroi ASC NULLS LAST, stock_cost DESC NULLS LAST';
    case 'gmroi_desc':
      return 'gmroi DESC NULLS LAST, sales_12m DESC NULLS LAST';
    case 'score_asc':
      return 'score ASC NULLS LAST, sku ASC';
    case 'score_desc':
      return 'score DESC NULLS LAST, stock_cost DESC NULLS LAST';
    case 'po_asc':
      return 'po_qty ASC, stock_cost DESC NULLS LAST';
    case 'po_desc':
      return 'po_qty DESC, stock_cost DESC NULLS LAST';
    case 'stock_asc':
      return 'stock_cost ASC NULLS LAST, sku ASC';
    case 'stock_desc':
    default:
      return 'stock_cost DESC NULLS LAST, sku ASC';
  }
}

export async function queryS27Skus(filters: S27SkuQuery): Promise<{
  reportDate: string | null;
  hasDetails: boolean;
  total: number;
  page: number;
  pageSize: number;
  rows: S27SkuRow[];
}> {
  const batchRes = filters.reportDate
    ? await query<{ id: string; report_date: string; has_details: boolean }>(
        'SELECT id, report_date::text, has_details FROM s27_batches WHERE report_date = $1::date',
        [filters.reportDate],
      )
    : await query<{ id: string; report_date: string; has_details: boolean }>(
        'SELECT id, report_date::text, has_details FROM s27_batches ORDER BY report_date DESC LIMIT 1',
      );

  const batch = batchRes.rows[0];
  if (!batch) {
    return { reportDate: null, hasDetails: false, total: 0, page: 1, pageSize: 50, rows: [] };
  }
  const reportDate = String(batch.report_date).slice(0, 10);
  if (!batch.has_details) {
    return { reportDate, hasDetails: false, total: 0, page: 1, pageSize: 50, rows: [] };
  }

  const rawSize = Number(filters.pageSize);
  const pageSize = Number.isFinite(rawSize) ? Math.min(200, Math.max(10, Math.trunc(rawSize))) : 50;
  const rawPage = Number(filters.page);
  const page = Number.isFinite(rawPage) ? Math.min(100_000, Math.max(1, Math.trunc(rawPage))) : 1;
  const offset = (page - 1) * pageSize;

  const { whereSql, params } = buildSkuWhere(batch.id, filters);
  const countRes = await query<{ cnt: string }>(
    `SELECT count(*)::text AS cnt FROM s27_sku_details WHERE ${whereSql}`,
    params,
  );
  const total = Number(countRes.rows[0]?.cnt ?? 0);

  const orderSql = resolveSkuOrder(filters.sort);
  const dataParams = [...params, pageSize, offset];
  const rowsRes = await query<Record<string, unknown>>(
    `SELECT sku, brand, desc_text, buyer, is_pl, mch1, mch2, tier, quadrant,
            prob_level, score, main_prob, alert_tag, sales_12m, gp_12m, gp_pct,
            stock_cost, gmroi, shop_gmroi, po_qty, blocked_qty, turndays, extra_json
       FROM s27_sku_details
      WHERE ${whereSql}
      ORDER BY ${orderSql}
      LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
    dataParams,
  );

  return {
    reportDate,
    hasDetails: true,
    total,
    page,
    pageSize,
    rows: rowsRes.rows.map(mapSkuRow),
  };
}

export async function exportS27SkusForCsv(filters: S27SkuQuery): Promise<{
  reportDate: string | null;
  rows: S27SkuRow[];
}> {
  const batchRes = filters.reportDate
    ? await query<{ id: string; report_date: string; has_details: boolean }>(
        'SELECT id, report_date::text, has_details FROM s27_batches WHERE report_date = $1::date',
        [filters.reportDate],
      )
    : await query<{ id: string; report_date: string; has_details: boolean }>(
        'SELECT id, report_date::text, has_details FROM s27_batches ORDER BY report_date DESC LIMIT 1',
      );
  const batch = batchRes.rows[0];
  if (!batch || !batch.has_details) {
    return { reportDate: batch ? String(batch.report_date).slice(0, 10) : null, rows: [] };
  }
  const { whereSql, params } = buildSkuWhere(batch.id, filters);
  const orderSql = resolveSkuOrder(filters.sort);
  const rowsRes = await query<Record<string, unknown>>(
    `SELECT sku, brand, desc_text, buyer, is_pl, mch1, mch2, tier, quadrant,
            prob_level, score, main_prob, alert_tag, sales_12m, gp_12m, gp_pct,
            stock_cost, gmroi, shop_gmroi, po_qty, blocked_qty, turndays, extra_json
       FROM s27_sku_details
      WHERE ${whereSql}
      ORDER BY ${orderSql}
      LIMIT 10000`,
    params,
  );
  return {
    reportDate: String(batch.report_date).slice(0, 10),
    rows: rowsRes.rows.map(mapSkuRow),
  };
}

export interface S27GmroiAttributionQuery {
  fromDate?: string;
  toDate?: string;
  mch1?: string;
  buyer?: string;
  adjSst?: string;
  q?: string;
  limit?: number;
}

export interface S27GmroiAttributionItem {
  sku: string;
  brand: string;
  desc_text: string;
  buyer: string;
  mch1: string;
  mch2: string;
  status: 'both' | 'added' | 'removed';
  fromSales: number;
  toSales: number;
  fromGp: number;
  toGp: number;
  deltaGp: number;
  fromStock: number;
  toStock: number;
  deltaStock: number;
  fromShopStock: number;
  toShopStock: number;
  deltaShopStock: number;
  fromWhStock: number;
  toWhStock: number;
  deltaWhStock: number;
  fromGmroi: number | null;
  toGmroi: number | null;
  gpEffect: number;
  stockEffect: number;
  contribution: number;
  driver: 'gp_up' | 'gp_down' | 'wh_stock_down' | 'wh_stock_up' | 'shop_stock_down' | 'shop_stock_up';
}

export interface S27GmroiAttributionSummary {
  fromDate: string;
  toDate: string;
  skuCount: number;
  addedCount: number;
  removedCount: number;
  fromGp: number;
  toGp: number;
  deltaGp: number;
  fromStock: number;
  toStock: number;
  deltaStock: number;
  fromShopStock: number;
  toShopStock: number;
  fromWhStock: number;
  toWhStock: number;
  fromGmroi: number | null;
  toGmroi: number | null;
  deltaGmroi: number | null;
  gpEffectTotal: number;
  stockEffectTotal: number;
}

export interface S27GmroiAttributionResult {
  availableDates: string[];
  fromDate: string | null;
  toDate: string | null;
  summary: S27GmroiAttributionSummary | null;
  topPositive: S27GmroiAttributionItem[];
  topNegative: S27GmroiAttributionItem[];
}

function classifyAttributionDriver(
  gpEffect: number,
  stockEffect: number,
  deltaShopStock: number,
  deltaWhStock: number,
): S27GmroiAttributionItem['driver'] {
  if (Math.abs(gpEffect) >= Math.abs(stockEffect)) {
    return gpEffect >= 0 ? 'gp_up' : 'gp_down';
  }
  if (Math.abs(deltaWhStock) >= Math.abs(deltaShopStock)) {
    return stockEffect >= 0 ? 'wh_stock_down' : 'wh_stock_up';
  }
  return stockEffect >= 0 ? 'shop_stock_down' : 'shop_stock_up';
}

/**
 * Exact period-over-period SKU attribution for 全線 GMROI（含倉庫）:
 *   ΔGMROI = GMROI_1 - GMROI_0 = Σ_i [ (ΔGP_i - GMROI_0 * ΔStock_i) / S_1 ]
 * Decomposes each SKU's exact contribution into GP effect and Stock (shop vs warehouse) effect.
 */
export async function getS27GmroiAttribution(
  filters: S27GmroiAttributionQuery,
): Promise<S27GmroiAttributionResult> {
  const detailBatchesRes = await query<{ id: string; report_date: string }>(
    `SELECT id::text, report_date::text
       FROM s27_batches
      WHERE has_details = true
      ORDER BY report_date DESC`,
  );
  const batches = detailBatchesRes.rows.map((r) => ({
    id: r.id,
    report_date: String(r.report_date).slice(0, 10),
  }));
  const availableDates = batches.map((b) => b.report_date);

  if (batches.length < 2) {
    return {
      availableDates,
      fromDate: batches[0]?.report_date ?? null,
      toDate: batches[0]?.report_date ?? null,
      summary: null,
      topPositive: [],
      topNegative: [],
    };
  }

  const toBatch =
    (filters.toDate ? batches.find((b) => b.report_date === filters.toDate) : undefined) ?? batches[0]!;

  let fromBatch = filters.fromDate ? batches.find((b) => b.report_date === filters.fromDate) : undefined;
  if (!fromBatch) {
    // Default to ~1 month (closest to 28-35 days before toBatch), or earliest earlier batch
    const toMs = new Date(`${toBatch.report_date}T00:00:00Z`).getTime();
    const targetMs = toMs - 30 * 86400_000;
    const earlier = batches.filter((b) => b.report_date < toBatch.report_date);
    if (earlier.length > 0) {
      fromBatch = earlier.reduce((best, cur) => {
        const bestDiff = Math.abs(new Date(`${best.report_date}T00:00:00Z`).getTime() - targetMs);
        const curDiff = Math.abs(new Date(`${cur.report_date}T00:00:00Z`).getTime() - targetMs);
        return curDiff < bestDiff ? cur : best;
      });
    }
  }

  if (!fromBatch || fromBatch.id === toBatch.id) {
    return {
      availableDates,
      fromDate: fromBatch?.report_date ?? null,
      toDate: toBatch.report_date,
      summary: null,
      topPositive: [],
      topNegative: [],
    };
  }

  // Ensure chronological order if user picked reversed dates
  if (fromBatch.report_date > toBatch.report_date) {
    return getS27GmroiAttribution({
      ...filters,
      fromDate: toBatch.report_date,
      toDate: fromBatch.report_date,
    });
  }

  const params: unknown[] = [fromBatch.id, toBatch.id];
  const fClauses: string[] = ['batch_id = $1'];
  const tClauses: string[] = ['batch_id = $2'];
  appendSkuFilterClauses(fClauses, params, filters);
  // Build matching filter clauses for t using the same filter values
  const tFilterStart = params.length;
  appendSkuFilterClauses(tClauses, params, filters);
  void tFilterStart;

  const limit = Math.min(100, Math.max(5, filters.limit ?? 30));
  params.push(limit);
  const limitParam = `$${params.length}`;

  const sql = `
    WITH f AS (
      SELECT sku, brand, desc_text, buyer, mch1, mch2,
             COALESCE(sales_12m, 0)::float8 AS sales_12m,
             COALESCE(gp_12m, 0)::float8 AS gp_12m,
             COALESCE(stock_cost, 0)::float8 AS stock_cost,
             gmroi::float8 AS gmroi,
             COALESCE(NULLIF(extra_json->>'shopStock', ''), '0')::float8 AS shop_stock,
             COALESCE(NULLIF(extra_json->>'whStock', ''), '0')::float8 AS wh_stock
        FROM s27_sku_details
       WHERE ${fClauses.join(' AND ')}
    ),
    t AS (
      SELECT sku, brand, desc_text, buyer, mch1, mch2,
             COALESCE(sales_12m, 0)::float8 AS sales_12m,
             COALESCE(gp_12m, 0)::float8 AS gp_12m,
             COALESCE(stock_cost, 0)::float8 AS stock_cost,
             gmroi::float8 AS gmroi,
             COALESCE(NULLIF(extra_json->>'shopStock', ''), '0')::float8 AS shop_stock,
             COALESCE(NULLIF(extra_json->>'whStock', ''), '0')::float8 AS wh_stock
        FROM s27_sku_details
       WHERE ${tClauses.join(' AND ')}
    ),
    joined AS (
      SELECT
        COALESCE(t.sku, f.sku) AS sku,
        COALESCE(NULLIF(t.brand, ''), f.brand, '') AS brand,
        COALESCE(NULLIF(t.desc_text, ''), f.desc_text, '') AS desc_text,
        COALESCE(NULLIF(t.buyer, ''), f.buyer, '') AS buyer,
        COALESCE(NULLIF(t.mch1, ''), f.mch1, '') AS mch1,
        COALESCE(NULLIF(t.mch2, ''), f.mch2, '') AS mch2,
        CASE
          WHEN f.sku IS NULL THEN 'added'
          WHEN t.sku IS NULL THEN 'removed'
          ELSE 'both'
        END AS status,
        COALESCE(f.sales_12m, 0)::float8 AS from_sales,
        COALESCE(t.sales_12m, 0)::float8 AS to_sales,
        COALESCE(f.gp_12m, 0)::float8 AS from_gp,
        COALESCE(t.gp_12m, 0)::float8 AS to_gp,
        COALESCE(f.stock_cost, 0)::float8 AS from_stock,
        COALESCE(t.stock_cost, 0)::float8 AS to_stock,
        COALESCE(f.shop_stock, 0)::float8 AS from_shop_stock,
        COALESCE(t.shop_stock, 0)::float8 AS to_shop_stock,
        COALESCE(f.wh_stock, 0)::float8 AS from_wh_stock,
        COALESCE(t.wh_stock, 0)::float8 AS to_wh_stock,
        f.gmroi AS from_gmroi,
        t.gmroi AS to_gmroi
      FROM f
      FULL OUTER JOIN t ON f.sku = t.sku
    ),
    totals AS (
      SELECT
        count(*)::int AS sku_count,
        count(*) FILTER (WHERE status = 'added')::int AS added_count,
        count(*) FILTER (WHERE status = 'removed')::int AS removed_count,
        COALESCE(sum(from_gp), 0)::float8 AS from_gp,
        COALESCE(sum(to_gp), 0)::float8 AS to_gp,
        COALESCE(sum(from_stock), 0)::float8 AS from_stock,
        COALESCE(sum(to_stock), 0)::float8 AS to_stock,
        COALESCE(sum(from_shop_stock), 0)::float8 AS from_shop_stock,
        COALESCE(sum(to_shop_stock), 0)::float8 AS to_shop_stock,
        COALESCE(sum(from_wh_stock), 0)::float8 AS from_wh_stock,
        COALESCE(sum(to_wh_stock), 0)::float8 AS to_wh_stock
      FROM joined
    ),
    scored AS (
      SELECT
        j.*,
        (j.to_gp - j.from_gp) / tot.to_stock AS gp_effect,
        (-(tot.from_gp / tot.from_stock) * (j.to_stock - j.from_stock)) / tot.to_stock AS stock_effect,
        ((j.to_gp - j.from_gp) - (tot.from_gp / tot.from_stock) * (j.to_stock - j.from_stock)) / tot.to_stock AS contribution
      FROM joined j
      CROSS JOIN totals tot
      WHERE tot.to_stock > 0 AND tot.from_stock > 0
    ),
    filtered AS (
      SELECT *
      FROM scored
      WHERE NOT (
        abs(contribution) < 1e-8
        AND abs(to_gp - from_gp) < 0.01
        AND abs(to_stock - from_stock) < 0.01
      )
    ),
    pos AS (
      SELECT * FROM filtered
      WHERE contribution > 0
      ORDER BY contribution DESC
      LIMIT ${limitParam}
    ),
    neg AS (
      SELECT * FROM filtered
      WHERE contribution < 0
      ORDER BY contribution ASC
      LIMIT ${limitParam}
    )
    SELECT
      (SELECT row_to_json(totals) FROM totals) AS totals_json,
      COALESCE((SELECT json_agg(p ORDER BY p.contribution DESC) FROM pos p), '[]'::json) AS pos_json,
      COALESCE((SELECT json_agg(n ORDER BY n.contribution ASC) FROM neg n), '[]'::json) AS neg_json
  `;

  const res = await query<{
    totals_json: Record<string, unknown>;
    pos_json: Array<Record<string, unknown>>;
    neg_json: Array<Record<string, unknown>>;
  }>(sql, params);

  const row = res.rows[0];
  const tot = row?.totals_json ?? {};
  const skuCount = Number(tot.sku_count ?? 0);
  const addedCount = Number(tot.added_count ?? 0);
  const removedCount = Number(tot.removed_count ?? 0);
  const fromGp = Number(tot.from_gp ?? 0);
  const toGp = Number(tot.to_gp ?? 0);
  const fromStock = Number(tot.from_stock ?? 0);
  const toStock = Number(tot.to_stock ?? 0);
  const fromShopStock = Number(tot.from_shop_stock ?? 0);
  const toShopStock = Number(tot.to_shop_stock ?? 0);
  const fromWhStock = Number(tot.from_wh_stock ?? 0);
  const toWhStock = Number(tot.to_wh_stock ?? 0);

  const fromGmroi = fromStock > 0 ? fromGp / fromStock : null;
  const toGmroi = toStock > 0 ? toGp / toStock : null;
  const deltaGmroi = fromGmroi !== null && toGmroi !== null ? toGmroi - fromGmroi : null;

  const baseGmroi = fromGmroi ?? 0;
  const denom = toStock > 0 ? toStock : 0;

  const mapAttrItem = (r: Record<string, unknown>): S27GmroiAttributionItem => {
    const fGp = Number(r.from_gp ?? 0);
    const tGp = Number(r.to_gp ?? 0);
    const fSt = Number(r.from_stock ?? 0);
    const tSt = Number(r.to_stock ?? 0);
    const fShop = Number(r.from_shop_stock ?? 0);
    const tShop = Number(r.to_shop_stock ?? 0);
    const fWh = Number(r.from_wh_stock ?? 0);
    const tWh = Number(r.to_wh_stock ?? 0);
    const gpEffect = Number(r.gp_effect ?? 0);
    const stockEffect = Number(r.stock_effect ?? 0);
    const dShop = tShop - fShop;
    const dWh = tWh - fWh;
    return {
      sku: String(r.sku),
      brand: String(r.brand ?? ''),
      desc_text: String(r.desc_text ?? ''),
      buyer: String(r.buyer ?? ''),
      mch1: String(r.mch1 ?? ''),
      mch2: String(r.mch2 ?? ''),
      status: r.status as 'both' | 'added' | 'removed',
      fromSales: Number(r.from_sales ?? 0),
      toSales: Number(r.to_sales ?? 0),
      fromGp: fGp,
      toGp: tGp,
      deltaGp: tGp - fGp,
      fromStock: fSt,
      toStock: tSt,
      deltaStock: tSt - fSt,
      fromShopStock: fShop,
      toShopStock: tShop,
      deltaShopStock: dShop,
      fromWhStock: fWh,
      toWhStock: tWh,
      deltaWhStock: dWh,
      fromGmroi: toNum(r.from_gmroi),
      toGmroi: toNum(r.to_gmroi),
      gpEffect,
      stockEffect,
      contribution: Number(r.contribution ?? 0),
      driver: classifyAttributionDriver(gpEffect, stockEffect, dShop, dWh),
    };
  };

  const topPositive = (Array.isArray(row?.pos_json) ? row.pos_json : []).map(mapAttrItem);
  const topNegative = (Array.isArray(row?.neg_json) ? row.neg_json : []).map(mapAttrItem);

  const gpEffectTotal = denom > 0 ? (toGp - fromGp) / denom : 0;
  const stockEffectTotal = denom > 0 && fromGmroi !== null ? (-baseGmroi * (toStock - fromStock)) / denom : 0;

  return {
    availableDates,
    fromDate: fromBatch.report_date,
    toDate: toBatch.report_date,
    summary: {
      fromDate: fromBatch.report_date,
      toDate: toBatch.report_date,
      skuCount,
      addedCount,
      removedCount,
      fromGp,
      toGp,
      deltaGp: toGp - fromGp,
      fromStock,
      toStock,
      deltaStock: toStock - fromStock,
      fromShopStock,
      toShopStock,
      fromWhStock,
      toWhStock,
      fromGmroi,
      toGmroi,
      deltaGmroi,
      gpEffectTotal,
      stockEffectTotal,
    },
    topPositive,
    topNegative,
  };
}
