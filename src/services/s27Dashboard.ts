import { query, withTransaction } from '../db/pool.js';
import { config } from '../config.js';
import {
  buildAdjSstSummary,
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
    created_at: String(r.created_at ?? ''),
    updated_at: String(r.updated_at ?? ''),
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
}> {
  const batches = await listS27Batches();
  if (batches.length === 0) {
    return { batches: [], trend: [], selected: null, previous: null, summary: null };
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
          WHERE batch_id = $1 AND buyer <> ''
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
        WHERE batch_id = ANY($1::uuid[]) AND buyer <> ''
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
      for (const by of bSum.buyers) buyerGmroi[by.buyer] = by.gmroi;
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

  return { batches, trend, selected, previous, summary };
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

function buildSkuWhere(batchId: string, filters: S27SkuQuery): { whereSql: string; params: unknown[] } {
  const clauses: string[] = ['batch_id = $1'];
  const params: unknown[] = [batchId];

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

  const pageSize = Math.min(200, Math.max(10, Number(filters.pageSize) || 50));
  const page = Math.max(1, Number(filters.page) || 1);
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
