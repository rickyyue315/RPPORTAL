import { query, withTransaction } from '../db/pool.js';
import { toHKDateString, toHKString } from '../lib/time.js';
import type { PoolClient } from 'pg';
import { PassThrough, type Writable } from 'node:stream';
import ExcelJS from 'exceljs';
import type { ZeroSalesSkuSummaryRow } from '../lib/zeroSalesSkuSummary.js';
import { getEffectiveOmBySite } from './effectiveOm.js';

export interface ZeroSalesBatchRow {
  id: string;
  week_label: string;
  note: string;
  row_count: number;
  store_count: number;
  content_hash: string;
  created_by: string;
  created_at: string;
  /** 封存時間 (null = 派發中，未封存) */
  closed_at: string | null;
  closed_by: string;
  close_reason: string;
  /** 是否已封存（只供查閱）；與 closed_at 同步 */
  is_archived: boolean;
  /** 本週是否需要店舖回覆；false = 「本週無須回覆」，只顯示 Top 10 清單 */
  reply_required: boolean;
  /** 給店舖看的說明（空白 = 用預設文案） */
  reply_notice: string;
  /** 店舖現時可否回覆 = 未封存 AND 需要回覆 */
  is_open: boolean;
  /** 本期附上的 By SKU 全公司匯總行數（0 = 該期冇上載） */
  sku_summary_rows?: number;
  sku_summary_filename?: string;
  replied_count?: number;
  pending_count?: number;
}

/** 被新批次自動封存的舊批次（上載回應 / 審計用） */
export interface ZeroSalesClosedBatch {
  id: string;
  week_label: string;
  /** 封存時仍未回覆的行數（此後不可再回覆） */
  pending: number;
}

export interface ZeroSalesItemRow {
  id: string;
  batch_id: string;
  site_code: string;
  sku: string;
  payload: Record<string, string>;
  status: 'pending' | 'replied';
  reason_code: string | null;
  reason_label: string | null;
  reason_note: string;
  replied_at: string | null;
  replied_by: string | null;
  week_label?: string;
  batch_created_at?: string;
  /** 批次封存時間 (null = 仍可回覆) */
  batch_closed_at?: string | null;
  /** 此行所屬週次是否需要回覆；false = 「本週無須回覆」，只供參考 */
  reply_required?: boolean;
  /** 此行現時可否回覆 = 未封存 AND 需要回覆 */
  is_open?: boolean;
  /** SKU 上載日期 (日 only，YYYY-MM-DD) */
  batch_date?: string;
  /** 已回覆次數：0=未回覆，1=已回覆未改過，2=已用完修改機會 */
  reply_count: number;
  /** 截至本行所屬批次（含本行）同店同 SKU 累計出現次數（當時為止，非全期總數） */
  occurrence_count?: number;
  /** 是否重複上榜（occurrence_count >= 2） */
  is_repeat?: boolean;
  /** 上一次出現的週次 / 回覆（無則為 null） */
  prev_week_label?: string | null;
  prev_status?: string | null;
  /** 上一次回覆的原因 code（快捷「帶入上次回覆」用，無則為 null） */
  prev_reason_code?: string | null;
  prev_reason_label?: string | null;
  prev_reason_note?: string;
  prev_replied_at?: string | null;
  /** 此行的回覆是否由系統自動套用上次回覆（店舖尚未自行提交） */
  auto_filled?: boolean;
  auto_filled_at?: string | null;
  /** 自動套用的來源批次 / 週次 */
  auto_filled_from_batch_id?: string | null;
  auto_filled_from_week?: string;
  /** 此行的寫入上限：2 = 初次回覆 + 1 次修改；3 = 自動套用 + 2 次修改 */
  reply_limit?: number;
  /**
   * 全公司層面的同款貨表現（來自同批次附上的 By SKU 匯總）。
   * null = 該期未附匯總或此 SKU 對不上，店舖頁不顯示此行（不會補 0）。
   */
  company?: ZeroSalesCompanyStats | null;
}

/**
 * 全公司同款貨數字。所有欄位可為 null：原表空白／缺欄一律留空，
 * 前端必須分得開「0 件」與「冇資料」。
 */
export interface ZeroSalesCompanyStats {
  /** 有貨店舖數 (No. of Shop Carry) */
  carry_shops: number | null;
  /** 90 日零銷售且有過量存貨的店舖數 (No. of Overstock Shop (P90D 0 Sales)) */
  zero_sale_shops: number | null;
  /** 全公司 90 日合計賣出件數 (Sold Qty (P90D)) */
  sold_qty_p90d: number | null;
  /** 店舖月均銷量 (Shop Monthly Sold Qty (P90D)) */
  monthly_sold: number | null;
  /** 全公司 90 日 Net Sales（金額，可選） */
  net_sales_p90d: number | null;
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : null;
}

export interface ZeroSalesReasonRow {
  code: string;
  label: string;
  sort_order: number;
  active: boolean;
  require_note: boolean;
}

export async function listReasons(activeOnly = true): Promise<ZeroSalesReasonRow[]> {
  const sql = activeOnly
    ? 'SELECT code, label, sort_order, active, require_note FROM zero_sales_reasons WHERE active = true ORDER BY sort_order, code'
    : 'SELECT code, label, sort_order, active, require_note FROM zero_sales_reasons ORDER BY sort_order, code';
  const r = await query<ZeroSalesReasonRow>(sql);
  return r.rows;
}

function mapBatchRow(b: ZeroSalesBatchRow): ZeroSalesBatchRow {
  const replyRequired = b.reply_required !== false;
  return {
    ...b,
    created_at: toHKString(b.created_at),
    closed_at: b.closed_at ? toHKString(b.closed_at) : null,
    reply_required: replyRequired,
    reply_notice: b.reply_notice ?? '',
    is_archived: Boolean(b.closed_at),
    is_open: !b.closed_at && replyRequired,
  };
}

export async function listBatches(): Promise<ZeroSalesBatchRow[]> {
  const r = await query<ZeroSalesBatchRow>(
    `SELECT b.*,
      (SELECT count(*)::int FROM zero_sales_items i WHERE i.batch_id = b.id AND i.status = 'replied') AS replied_count,
      (SELECT count(*)::int FROM zero_sales_items i WHERE i.batch_id = b.id AND i.status = 'pending') AS pending_count
     FROM zero_sales_batches b ORDER BY b.created_at DESC, b.id DESC LIMIT 100`,
  );
  return r.rows.map(mapBatchRow);
}

export interface ZeroSalesBatchPage {
  batches: ZeroSalesBatchRow[];
  total: number;
}

export async function listBatchesPage(opts: { page?: number; pageSize?: number } = {}): Promise<ZeroSalesBatchPage> {
  const page = Math.max(1, Math.trunc(opts.page ?? 1) || 1);
  const pageSize = Math.min(100, Math.max(1, Math.trunc(opts.pageSize ?? 20) || 20));
  const offset = (page - 1) * pageSize;
  const [count, r] = await Promise.all([
    query<{ count: string }>('SELECT count(*)::text AS count FROM zero_sales_batches'),
    query<ZeroSalesBatchRow>(
      `SELECT b.*,
        (SELECT count(*)::int FROM zero_sales_items i WHERE i.batch_id = b.id AND i.status = 'replied') AS replied_count,
        (SELECT count(*)::int FROM zero_sales_items i WHERE i.batch_id = b.id AND i.status = 'pending') AS pending_count
       FROM zero_sales_batches b ORDER BY b.created_at DESC, b.id DESC LIMIT $1 OFFSET $2`,
      [pageSize, offset],
    ),
  ]);
  return { total: Number(count.rows[0]?.count ?? 0), batches: r.rows.map(mapBatchRow) };
}

export interface ZeroSalesBatchOption {
  id: string;
  week_label: string;
  closed_at: string | null;
  close_reason: string;
  /** false = 本週無須回覆（只顯示 Top 10，不計入待回覆） */
  reply_required: boolean;
  replied_count: number;
  pending_count: number;
  is_archived: boolean;
  is_open: boolean;
}

/** Lightweight list of every batch for the export / stats dropdowns (not paginated). */
export async function listBatchOptions(): Promise<ZeroSalesBatchOption[]> {
  const r = await query<Omit<ZeroSalesBatchOption, 'is_open' | 'is_archived'> & { reply_required: boolean | null }>(
    `SELECT b.id, b.week_label, b.closed_at, b.close_reason, b.reply_required,
      (SELECT count(*)::int FROM zero_sales_items i WHERE i.batch_id = b.id AND i.status = 'replied') AS replied_count,
      (SELECT count(*)::int FROM zero_sales_items i WHERE i.batch_id = b.id AND i.status = 'pending') AS pending_count
     FROM zero_sales_batches b ORDER BY b.created_at DESC, b.id DESC`,
  );
  return r.rows.map((b) => {
    const replyRequired = b.reply_required !== false;
    return {
      ...b,
      reply_required: replyRequired,
      closed_at: b.closed_at ? toHKString(b.closed_at) : null,
      is_archived: Boolean(b.closed_at),
      is_open: !b.closed_at && replyRequired,
    };
  });
}

export interface ZeroSalesSummary {
  batches: number;
  /** 全部派發行數（含「無須回覆」週次，方便知道曾派發幾多 SKU） */
  total: number;
  replied: number;
  /** 仍可回覆的未回覆行數（只在開放且需要回覆的週次） */
  pending: number;
  /** 已封存週次中當時未回覆的行數（只供歷史統計，店舖不可再回覆；不含無須回覆週次） */
  overdue: number;
  /** 「本週無須回覆」週次的行數（不計入 pending / overdue / 回覆率分母） */
  no_reply: number;
  /** 「本週無須回覆」的批次數 */
  no_reply_batches: number;
  locked: number;
  reply_rate: number;
  /**
   * 已回覆之中，仍屬「系統自動套用上次回覆」的行數（店舖未確認、未修改）。
   * 這些行計入 replied / reply_rate，但唔係店舖今週真的跟進過。
   */
  auto_filled: number;
  /** 店舖自行提交（或已確認／修改）的回覆行數 = replied − auto_filled */
  store_confirmed: number;
  /** 只計店舖自行回覆的回覆率（分母與 reply_rate 相同），用來看真實跟進程度 */
  reply_rate_confirmed: number;
  stores_total: number;
  stores_pending: number;
  stores_overdue: number;
  stores_done: number;
  /** 同店同 SKU 出現 ≥2 次的組數（仍未改善的高危組） */
  repeat_groups: number;
  /** 屬於重複組的總行數 */
  repeat_rows: number;
  latest_batch: {
    id: string;
    week_label: string;
    total: number;
    replied: number;
    /** 該週次已回覆之中，仍屬系統自動套用的行數 */
    auto_filled: number;
    pending: number;
    stores_total: number;
    stores_pending: number;
    created_at: string;
    closed_at: string | null;
    /** 該週次是否需要店舖回覆（false = 本週無須回覆） */
    reply_required: boolean;
    is_open: boolean;
  } | null;
  by_reason: Array<{ reason_code: string; reason_label: string; count: number }>;
  /** 待回覆店舖（按 OM 匯總）：只計仍開放的週次；每列為一個 OM 的待回覆店數 / 行數 */
  pending_by_om: Array<{
    om: string;
    stores_total: number;
    stores_pending: number;
    total: number;
    replied: number;
    pending: number;
  }>;
  pending_by_store: Array<{
    site_code: string;
    shop: string;
    om: string;
    total: number;
    replied: number;
    pending: number;
  }>;
}

/**
 * 跨批次總覽：總數 / 回覆率 / 原因分佈 / 待回覆店舖排行（供後台統計面板）。
 * 跨批次模式下 pending 只計仍開放且需要回覆的週次，已封存而未回覆的行另計 overdue；
 * 指定 batch_id 時則如實顯示該批次的 pending（供後台查歷史），overdue 固定為 0。
 * 「本週無須回覆」的批次：行數另計 no_reply，永不計入 pending / overdue，亦不計入回覆率分母。
 * OM 匯總／下鑽以最新上載存貨報表的 OM 為準（未出現於報表的店舖 fallback stores.om）。
 */
export async function getZeroSalesSummary(batchId?: string): Promise<ZeroSalesSummary> {
  const batchFilter = batchId ? 'AND i.batch_id = $1' : '';
  // 跨批次：「可回覆」= 批次未封存 AND 需要回覆；指定批次：不設封存限制（照示該批歷史狀態），但仍要需要回覆
  const openFilter = batchId
    ? 'EXISTS (SELECT 1 FROM zero_sales_batches ob WHERE ob.id = i.batch_id AND ob.reply_required = true)'
    : 'EXISTS (SELECT 1 FROM zero_sales_batches ob WHERE ob.id = i.batch_id AND ob.closed_at IS NULL AND ob.reply_required = true)';
  const closedFilter = batchId
    ? 'FALSE'
    : 'EXISTS (SELECT 1 FROM zero_sales_batches cb WHERE cb.id = i.batch_id AND cb.closed_at IS NOT NULL AND cb.reply_required = true)';
  // 無須回覆的行：不計入待辦 / 逾期 / 回覆率
  const noReplyFilter = 'EXISTS (SELECT 1 FROM zero_sales_batches nb WHERE nb.id = i.batch_id AND nb.reply_required = false)';
  const params: unknown[] = batchId ? [batchId] : [];
  // 零銷售後台的 OM 分類跟隨最新上載存貨報表；唔再用歷史 stores.om。
  const effectiveOmBySite = await getEffectiveOmBySite();
  const overall = await query<{
    batches: string;
    no_reply_batches: string;
    total: string;
    replied: string;
    auto_filled: string;
    replied_required: string;
    no_reply: string;
    pending: string;
    overdue: string;
    locked: string;
    stores_total: string;
    stores_pending: string;
    stores_overdue: string;
    stores_unresolved: string;
  }>(
    `SELECT
      (SELECT count(*)::text FROM zero_sales_batches) AS batches,
      (SELECT count(*)::text FROM zero_sales_batches b WHERE b.reply_required = false
        ${batchId ? 'AND b.id = $1' : ''}) AS no_reply_batches,
      (SELECT count(*)::text FROM zero_sales_items i WHERE TRUE ${batchFilter}) AS total,
      (SELECT count(*)::text FROM zero_sales_items i WHERE i.status = 'replied' ${batchFilter}) AS replied,
      (SELECT count(*)::text FROM zero_sales_items i
        WHERE i.status = 'replied' AND i.auto_filled_at IS NOT NULL AND NOT (${noReplyFilter}) ${batchFilter}) AS auto_filled,
      (SELECT count(*)::text FROM zero_sales_items i WHERE i.status = 'replied' AND NOT (${noReplyFilter}) ${batchFilter}) AS replied_required,
      (SELECT count(*)::text FROM zero_sales_items i WHERE TRUE AND (${noReplyFilter}) ${batchFilter}) AS no_reply,
      (SELECT count(*)::text FROM zero_sales_items i WHERE i.status = 'pending' AND (${openFilter}) ${batchFilter}) AS pending,
      (SELECT count(*)::text FROM zero_sales_items i WHERE i.status = 'pending' AND (${closedFilter}) ${batchFilter}) AS overdue,
      (SELECT count(*)::text FROM zero_sales_items i WHERE i.reply_count >= COALESCE(i.reply_limit, 2) ${batchFilter}) AS locked,
      (SELECT count(DISTINCT i.site_code)::text FROM zero_sales_items i WHERE TRUE ${batchFilter}) AS stores_total,
      (SELECT count(DISTINCT i.site_code)::text FROM zero_sales_items i WHERE i.status = 'pending' AND (${openFilter}) ${batchFilter}) AS stores_pending,
      (SELECT count(DISTINCT i.site_code)::text FROM zero_sales_items i WHERE i.status = 'pending' AND (${closedFilter}) ${batchFilter}) AS stores_overdue,
      (SELECT count(DISTINCT i.site_code)::text FROM zero_sales_items i WHERE i.status = 'pending' AND ((${openFilter}) OR (${closedFilter})) ${batchFilter}) AS stores_unresolved`,
    params,
  );
  const o = overall.rows[0]!;
  const total = Number(o.total ?? 0);
  const replied = Number(o.replied ?? 0);
  const autoFilled = Number(o.auto_filled ?? 0);
  const noReply = Number(o.no_reply ?? 0);
  // 回覆率只針對「需要回覆」的行，避免無須回覆的週次拖低比率
  const requiredTotal = Math.max(0, total - noReply);
  const repliedRequired = Number(o.replied_required ?? 0);
  // 扣除系統自動套用後，才是店舖今週真的提交過的數目（自動套用只會出現在需要回覆的週次）
  const confirmedRequired = Math.max(0, repliedRequired - autoFilled);
  const pending = Number(o.pending ?? 0);
  const storesTotal = Number(o.stores_total ?? 0);
  const storesPending = Number(o.stores_pending ?? 0);
  const storesOverdue = Number(o.stores_overdue ?? 0);
  const storesUnresolved = Number(o.stores_unresolved ?? 0);

  const reasonRows = await query<{ reason_code: string; reason_label: string; count: string }>(
    `SELECT COALESCE(i.reason_code, '') AS reason_code,
            COALESCE(i.reason_label, '（未分類）') AS reason_label,
            count(*)::text AS count
       FROM zero_sales_items i
      WHERE i.status = 'replied' ${batchFilter}
      GROUP BY i.reason_code, i.reason_label
      ORDER BY count(*) DESC, i.reason_label`,
    params,
  );

  // 待跟進店舖：只計仍開放的週次（已封存而未回覆不可能再補，不應留在待辦）
  const storeRows = await query<{ site_code: string; shop: string; om: string; total: string; replied: string; pending: string }>(
    `SELECT i.site_code,
            COALESCE(s.shop, '') AS shop,
            COALESCE(s.om, '') AS om,
            count(*)::text AS total,
            count(*) FILTER (WHERE i.status = 'replied')::text AS replied,
            count(*) FILTER (WHERE i.status = 'pending')::text AS pending
       FROM zero_sales_items i
       LEFT JOIN stores s ON s.site_code = i.site_code
      WHERE TRUE ${batchFilter} AND (${openFilter})
      GROUP BY i.site_code, s.shop, s.om
     HAVING count(*) FILTER (WHERE i.status = 'pending') > 0
      ORDER BY count(*) FILTER (WHERE i.status = 'pending') DESC, i.site_code
      LIMIT 50`,
    params,
  );

  const omRows = await query<{ site_code: string; total: string; replied: string; pending: string }>(
    `SELECT i.site_code,
            count(*)::text AS total,
            count(*) FILTER (WHERE i.status = 'replied')::text AS replied,
            count(*) FILTER (WHERE i.status = 'pending')::text AS pending
       FROM zero_sales_items i
      WHERE TRUE ${batchFilter} AND (${openFilter})
      GROUP BY i.site_code`,
    params,
  );

  const omAgg = new Map<string, {
    om: string;
    stores: Set<string>;
    storesPending: Set<string>;
    total: number;
    replied: number;
    pending: number;
  }>();
  for (const row of omRows.rows) {
    const om = effectiveOmBySite.get(row.site_code.toUpperCase())?.om?.trim() || '（未設定）';
    let agg = omAgg.get(om);
    if (!agg) {
      agg = { om, stores: new Set(), storesPending: new Set(), total: 0, replied: 0, pending: 0 };
      omAgg.set(om, agg);
    }
    const total = Number(row.total ?? 0);
    const replied = Number(row.replied ?? 0);
    const pending = Number(row.pending ?? 0);
    agg.stores.add(row.site_code);
    if (pending > 0) agg.storesPending.add(row.site_code);
    agg.total += total;
    agg.replied += replied;
    agg.pending += pending;
  }
  const pendingByOm = [...omAgg.values()]
    .filter((agg) => agg.pending > 0)
    .sort((a, b) => b.pending - a.pending || a.om.localeCompare(b.om, 'zh-Hant'))
    .map((agg) => ({
      om: agg.om,
      stores_total: agg.stores.size,
      stores_pending: agg.storesPending.size,
      total: agg.total,
      replied: agg.replied,
      pending: agg.pending,
    }));

  const latest = await query<{
    id: string;
    week_label: string;
    total: string;
    replied: string;
    auto_filled: string;
    pending: string;
    stores_total: string;
    stores_pending: string;
    created_at: string;
    closed_at: string | null;
    reply_required: boolean;
  }>(
    `SELECT b.id, b.week_label, b.created_at, b.closed_at, b.reply_required,
            (SELECT count(*)::text FROM zero_sales_items i WHERE i.batch_id = b.id) AS total,
            (SELECT count(*)::text FROM zero_sales_items i WHERE i.batch_id = b.id AND i.status = 'replied') AS replied,
            (SELECT count(*)::text FROM zero_sales_items i
              WHERE i.batch_id = b.id AND i.status = 'replied' AND i.auto_filled_at IS NOT NULL) AS auto_filled,
            (SELECT count(*)::text FROM zero_sales_items i WHERE i.batch_id = b.id AND i.status = 'pending') AS pending,
            (SELECT count(DISTINCT i.site_code)::text FROM zero_sales_items i WHERE i.batch_id = b.id) AS stores_total,
            (SELECT count(DISTINCT i.site_code)::text FROM zero_sales_items i WHERE i.batch_id = b.id AND i.status = 'pending') AS stores_pending
       FROM zero_sales_batches b ORDER BY b.created_at DESC LIMIT 1`,
  );
  const lb = latest.rows[0] ?? null;

  // 重複上榜：只在跨批次總覽計算；若指定單一批次則必為 0（批次內 site+sku 唯一）
  let repeatGroups = 0;
  let repeatRows = 0;
  if (!batchId) {
    const repeat = await query<{ groups: string; rows: string }>(
      `SELECT COUNT(*)::text AS groups, COALESCE(SUM(cnt), 0)::text AS rows
         FROM (SELECT COUNT(*) AS cnt FROM zero_sales_items GROUP BY site_code, sku HAVING COUNT(*) >= 2) t`,
    );
    repeatGroups = Number(repeat.rows[0]?.groups ?? 0);
    repeatRows = Number(repeat.rows[0]?.rows ?? 0);
  }

  return {
    batches: Number(o.batches ?? 0),
    total,
    replied,
    pending,
    overdue: Number(o.overdue ?? 0),
    no_reply: noReply,
    no_reply_batches: Number(o.no_reply_batches ?? 0),
    locked: Number(o.locked ?? 0),
    reply_rate: requiredTotal ? Math.min(100, Math.round((repliedRequired / requiredTotal) * 1000) / 10) : 0,
    auto_filled: autoFilled,
    store_confirmed: Math.max(0, replied - autoFilled),
    reply_rate_confirmed: requiredTotal
      ? Math.min(100, Math.round((confirmedRequired / requiredTotal) * 1000) / 10)
      : 0,
    stores_total: storesTotal,
    stores_pending: storesPending,
    stores_overdue: storesOverdue,
    stores_done: Math.max(0, storesTotal - storesUnresolved),
    repeat_groups: repeatGroups,
    repeat_rows: repeatRows,
    latest_batch: lb
      ? {
          id: lb.id,
          week_label: lb.week_label,
          total: Number(lb.total ?? 0),
          replied: Number(lb.replied ?? 0),
          auto_filled: Number(lb.auto_filled ?? 0),
          // 無須回覆的週次：pending 一律顯示 0，避免變成清不完的待辦
          pending: lb.reply_required === false ? 0 : Number(lb.pending ?? 0),
          stores_total: Number(lb.stores_total ?? 0),
          stores_pending: lb.reply_required === false ? 0 : Number(lb.stores_pending ?? 0),
          created_at: toHKString(lb.created_at),
          closed_at: lb.closed_at ? toHKString(lb.closed_at) : null,
          reply_required: lb.reply_required !== false,
          is_open: !lb.closed_at && lb.reply_required !== false,
        }
      : null,
    by_reason: reasonRows.rows.map((r) => ({
      reason_code: r.reason_code,
      reason_label: r.reason_label,
      count: Number(r.count ?? 0),
    })),
    pending_by_store: storeRows.rows.map((r) => ({
      site_code: r.site_code,
      shop: r.shop ?? '',
      om: effectiveOmBySite.get(r.site_code.toUpperCase())?.om ?? r.om ?? '',
      total: Number(r.total ?? 0),
      replied: Number(r.replied ?? 0),
      pending: Number(r.pending ?? 0),
    })),
    pending_by_om: pendingByOm,
  };
}

export interface ZeroSalesPendingStoreRow {
  site_code: string;
  shop: string;
  om: string;
  total: number;
  replied: number;
  pending: number;
}

/** 後台 OM 下鑽：取某 OM（或全部 OM）仍有待回覆的店舖名單；與 summary 同樣支援 batch 範圍。
 *  不指定批次時只計仍開放的週次（已封存的未回覆不會再變成回覆，不應留在待辦名單）。
 *  「本週無須回覆」的週次永不列入待辦。 */
export async function listZeroSalesPendingStores(filter: { batchId?: string; om?: string } = {}): Promise<ZeroSalesPendingStoreRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  // 「本週無須回覆」的週次沒有待辦；指定批次時仍要檢查該批次是否需要回覆
  if (filter.batchId) {
    params.push(filter.batchId);
    where.push(`i.batch_id = $${params.length}`);
    where.push(`EXISTS (SELECT 1 FROM zero_sales_batches b WHERE b.id = i.batch_id AND b.reply_required = true)`);
  } else {
    where.push(`EXISTS (SELECT 1 FROM zero_sales_batches b WHERE b.id = i.batch_id AND b.closed_at IS NULL AND b.reply_required = true)`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [r, effectiveOmBySite] = await Promise.all([
    query<{ site_code: string; shop: string; om: string; total: string; replied: string; pending: string }>(
      `SELECT i.site_code,
              COALESCE(MAX(s.shop), '') AS shop,
              COALESCE(MAX(s.om), '') AS om,
              COUNT(*)::text AS total,
              COUNT(*) FILTER (WHERE i.status = 'replied')::text AS replied,
              COUNT(*) FILTER (WHERE i.status = 'pending')::text AS pending
         FROM zero_sales_items i
         LEFT JOIN stores s ON s.site_code = i.site_code
        ${whereSql}
        GROUP BY i.site_code
       HAVING COUNT(*) FILTER (WHERE i.status = 'pending') > 0
        ORDER BY COUNT(*) FILTER (WHERE i.status = 'pending') DESC, i.site_code
        LIMIT 1000`,
      params,
    ),
    getEffectiveOmBySite(),
  ]);
  const om = (filter.om ?? '').trim();
  return r.rows
    .map((row) => ({
      site_code: row.site_code,
      shop: row.shop ?? '',
      om: effectiveOmBySite.get(row.site_code.toUpperCase())?.om ?? row.om ?? '',
      total: Number(row.total ?? 0),
      replied: Number(row.replied ?? 0),
      pending: Number(row.pending ?? 0),
    }))
    .filter((row) => {
      if (!om) return true;
      return om === '（未設定）' ? !row.om.trim() : row.om.trim() === om;
    });
}

export interface ZeroSalesExportFilter {
  batchId?: string;
  siteCode?: string;
  status?: 'pending' | 'replied';
  reasonCode?: string;
}

/** 統一匯出查詢：可跨批次按 Site / 狀態 / 原因篩選（上限 50000 行，約 2 年每週批次量） */
export async function listItemsForExport(filter: ZeroSalesExportFilter): Promise<ZeroSalesItemRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.batchId) {
    params.push(filter.batchId);
    where.push(`i.batch_id = $${params.length}`);
  }
  if (filter.siteCode) {
    params.push(filter.siteCode);
    where.push(`i.site_code = $${params.length}`);
  }
  if (filter.status === 'pending' || filter.status === 'replied') {
    params.push(filter.status);
    where.push(`i.status = $${params.length}`);
  }
  if (filter.reasonCode) {
    params.push(filter.reasonCode);
    where.push(`i.reason_code = $${params.length}`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const r = await query<ZeroSalesItemRow>(
    `SELECT i.*, b.week_label, b.reply_required, b.created_at AS batch_created_at, b.closed_at AS batch_closed_at
     FROM zero_sales_items i
     JOIN zero_sales_batches b ON b.id = i.batch_id
     ${whereSql} ORDER BY b.created_at DESC, i.site_code, i.sku LIMIT 50000`,
    params,
  );
  return r.rows.map((row) => ({
    ...row,
    payload: typeof row.payload === 'string' ? JSON.parse(row.payload as unknown as string) : (row.payload ?? {}),
    replied_at: row.replied_at ? toHKString(row.replied_at) : null,
    auto_filled_at: row.auto_filled_at ? toHKString(row.auto_filled_at as unknown as string) : null,
    auto_filled: Boolean(row.auto_filled_at),
    auto_filled_from_week: row.auto_filled_from_week ?? '',
    reply_limit: row.reply_limit ?? 2,
    batch_created_at: row.batch_created_at ? toHKString(row.batch_created_at as unknown as string) : undefined,
    batch_closed_at: row.batch_closed_at ? toHKString(row.batch_closed_at as unknown as string) : null,
    is_open: !row.batch_closed_at && row.reply_required !== false,
    batch_date: row.batch_created_at ? toHKDateString(row.batch_created_at as unknown as string) : undefined,
  }));
}

export interface ZeroSalesAutoFillResult {
  batch_id: string;
  week_label: string;
  /** 今次成功自動套用的行數 */
  applied: number;
  /** 執行前批次內的未回覆行數 */
  pending_before: number;
  /** 執行前批次內的已回覆行數 */
  replied_before: number;
  /** 執行後仍待回覆的行數 */
  remaining_pending: number;
}

/**
 * 為某一批次內「仍 pending」的重複上榜行，自動套用同店同 SKU 對上一次「出現」的店舖回覆。
 * 只有上一次出現本身是已回覆時才會套用；上次未回覆則保持 pending（不拿更舊的回覆硬套）。
 * - 永不修改 status='replied' 的行，所以已回覆店舖 / 已回覆 SKU 一定不受影響。
 * - onlyUnrepliedStores=true 時，只處理「完全未有人手回覆」的店舖：
 *   店舖只要有任何一行是店舖自行回覆（auto_filled_at IS NULL），全店跳過。
 * - 上次原因已停用、或需要補充說明但上次沒有填，會跳過並保持 pending，交由店舖自行回覆。
 */
async function autoFillZeroSalesRepliesWithClient(
  client: PoolClient,
  batchId: string,
  onlyUnrepliedStores: boolean,
): Promise<ZeroSalesAutoFillResult | null> {
  const batch = await client.query<{ week_label: string; reply_required: boolean }>(
    'SELECT week_label, reply_required FROM zero_sales_batches WHERE id = $1',
    [batchId],
  );
  const batchRow = batch.rows[0];
  if (!batchRow) return null;
  // 「本週無須回覆」的週次毋須逐條確認，套用只會製造無意義的 replied 紀錄
  if (batchRow.reply_required === false) {
    throw new ZeroSalesReplyError(`「${batchRow.week_label}」本週無須回覆，不需要自動套用重複回覆。`);
  }

  const applied = await client.query<{ applied: number }>(
    `WITH target AS (
       SELECT i.id, i.site_code, i.sku, b.created_at AS batch_created_at
         FROM zero_sales_items i
         JOIN zero_sales_batches b ON b.id = i.batch_id
        WHERE i.batch_id = $1 AND i.status = 'pending'
     ),
     prev AS (
       SELECT DISTINCT ON (t.id)
              t.id AS item_id,
              p.batch_id AS prev_batch_id,
              pb.week_label AS prev_week_label,
              p.status AS prev_status,
              p.reason_code,
              COALESCE(r.label, p.reason_label, p.reason_code) AS reason_label,
              COALESCE(p.reason_note, '') AS reason_note,
              r.active AS reason_active,
              r.require_note AS reason_require_note
         FROM target t
         JOIN zero_sales_items p
           ON p.site_code = t.site_code
          AND p.sku = t.sku
         JOIN zero_sales_batches pb ON pb.id = p.batch_id
         LEFT JOIN zero_sales_reasons r ON r.code = p.reason_code
        WHERE (pb.created_at, pb.id) < (t.batch_created_at, $1)
          AND pb.reply_required IS TRUE
        ORDER BY t.id, pb.created_at DESC, pb.id DESC
     ),
     updated AS (
       UPDATE zero_sales_items i
          SET status = 'replied',
              reason_code = p.reason_code,
              reason_label = p.reason_label,
              reason_note = p.reason_note,
              replied_at = now(),
              replied_by = '系統自動套用（' || p.prev_week_label || '）',
              replied_by_user_id = NULL,
              reply_count = 1,
              reply_limit = 3,
              auto_filled_at = now(),
              auto_filled_from_batch_id = p.prev_batch_id,
              auto_filled_from_week = p.prev_week_label,
              updated_at = now()
         FROM prev p
        WHERE i.id = p.item_id
          AND i.status = 'pending'
          AND p.prev_status = 'replied'
          AND p.reason_code IS NOT NULL
          AND p.reason_active IS TRUE
          AND NOT (p.reason_require_note IS TRUE AND BTRIM(p.reason_note) = '')
          AND ($2::boolean IS FALSE OR NOT EXISTS (
            SELECT 1 FROM zero_sales_items x
             WHERE x.batch_id = $1
               AND x.site_code = i.site_code
               AND x.status = 'replied'
               AND x.auto_filled_at IS NULL
          ))
        RETURNING 1
     )
     SELECT count(*)::int AS applied FROM updated`,
    [batchId, onlyUnrepliedStores],
  );
  const appliedCount = Number(applied.rows[0]?.applied ?? 0);

  const after = await client.query<{ remaining_pending: number; replied_after: number }>(
    `SELECT
       (SELECT count(*)::int FROM zero_sales_items WHERE batch_id = $1 AND status = 'pending') AS remaining_pending,
       (SELECT count(*)::int FROM zero_sales_items WHERE batch_id = $1 AND status = 'replied') AS replied_after`,
    [batchId],
  );
  const remainingPending = Number(after.rows[0]?.remaining_pending ?? 0);
  const repliedAfter = Number(after.rows[0]?.replied_after ?? 0);
  return {
    batch_id: batchId,
    week_label: batchRow.week_label,
    applied: appliedCount,
    pending_before: remainingPending + appliedCount,
    replied_before: Math.max(0, repliedAfter - appliedCount),
    remaining_pending: remainingPending,
  };
}

/** 後台手動為某一批次補套用（例如 2026-W43 已有部分店舖回覆，只套用未回覆店舖） */
export async function autoFillZeroSalesReplies(
  batchId: string,
  opts: { onlyUnrepliedStores?: boolean } = {},
): Promise<ZeroSalesAutoFillResult | null> {
  return withTransaction((client) =>
    autoFillZeroSalesRepliesWithClient(client, batchId, opts.onlyUnrepliedStores === true),
  );
}

/**
 * 上載零銷售批次時偵測到重複：同一週次或同一份檔案再上載一次。
 *
 * 為什麼要擋：新批次會即時封存所有舊批次（見 createBatch），所以重複上載會令
 * 第一個批次未回覆的行永久變成「逾期」，統計與店舖清單亦會出現兩個同名週次。
 * 管理員確認要重新派發時帶 force=true 略過。
 */
export class ZeroSalesDuplicateBatchError extends Error {
  constructor(
    readonly kind: 'week' | 'file',
    readonly existing: { id: string; week_label: string; created_at: string },
  ) {
    super(
      kind === 'week'
        ? `週次「${existing.week_label}」已於 ${existing.created_at} 建立過批次。`
          + '同一週再上載會令舊批次即時封存，未回覆的行會變成「逾期」。如要修正資料，請先刪除該批次。'
        : `此檔案已於 ${existing.created_at} 上載過（${existing.week_label}）。`
          + '如要重新派發，請確認「仍要上載」。',
    );
    this.name = 'ZeroSalesDuplicateBatchError';
  }
}

/**
 * 寫入 By SKU 全公司匯總（建立批次時同一交易內呼叫）。
 * 每 300 行一個 INSERT，避免 9,600 行一次過撞到參數上限；回傳實際寫入行數。
 */
async function insertSkuSummary(
  client: PoolClient,
  batchId: string,
  rows: ZeroSalesSkuSummaryRow[],
): Promise<number> {
  const CHUNK = 300;
  let written = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const values: unknown[] = [];
    const tuples: string[] = [];
    for (const r of chunk) {
      const n = values.length;
      tuples.push(`(${Array.from({ length: 16 }, (_, k) => `$${n + k + 1}`).join(', ')})`);
      values.push(
        batchId, r.sku, r.brand, r.desc_text, r.buyer, r.supply_source, r.item_status,
        r.carry_shops, r.zero_sale_shops, r.sold_qty_p90d, r.monthly_sold,
        r.shop_stock_qty, r.wh_stock_qty, r.total_stock_qty, r.net_sales_p90d, r.gp_p90d,
      );
    }
    await client.query(
      `INSERT INTO zero_sales_sku_summary
         (batch_id, sku, brand, desc_text, buyer, supply_source, item_status,
          carry_shops, zero_sale_shops, sold_qty_p90d, monthly_sold,
          shop_stock_qty, wh_stock_qty, total_stock_qty, net_sales_p90d, gp_p90d)
       VALUES ${tuples.join(', ')}
       ON CONFLICT (batch_id, sku) DO UPDATE SET
         brand = EXCLUDED.brand,
         desc_text = EXCLUDED.desc_text,
         buyer = EXCLUDED.buyer,
         supply_source = EXCLUDED.supply_source,
         item_status = EXCLUDED.item_status,
         carry_shops = EXCLUDED.carry_shops,
         zero_sale_shops = EXCLUDED.zero_sale_shops,
         sold_qty_p90d = EXCLUDED.sold_qty_p90d,
         monthly_sold = EXCLUDED.monthly_sold,
         shop_stock_qty = EXCLUDED.shop_stock_qty,
         wh_stock_qty = EXCLUDED.wh_stock_qty,
         total_stock_qty = EXCLUDED.total_stock_qty,
         net_sales_p90d = EXCLUDED.net_sales_p90d,
         gp_p90d = EXCLUDED.gp_p90d`,
      values,
    );
    written += chunk.length;
  }
  return written;
}

export async function createBatch(input: {
  weekLabel: string;
  note: string;
  rows: Array<{ siteCode: string; sku: string; data: Record<string, string> }>;
  contentHash: string;
  createdBy: string;
  /** 預設 true：重複上榜 SKU 自動套用上一次的店舖回覆（只套用新批次的 pending 行） */
  autoFillRepeats?: boolean;
  /** 預設 true：需要店舖回覆；false = 「本週無須回覆」，只顯示 Top 10 清單（不會自動套用重複回覆） */
  replyRequired?: boolean;
  /** 給店舖看的說明（空白 = 前端用預設文案） */
  replyNotice?: string;
  /** true = 略過「同週次／同檔案」重複上載檢查（管理員在確認對話框按確定後才帶上） */
  force?: boolean;
  /**
   * 同一次上載附帶的 By SKU 全公司匯總（可選）。
   * 與批次同一個交易寫入：匯總寫入失敗即整批回滾，不會出現「有批次但冇匯總」的半成品。
   */
  skuSummary?: {
    rows: ZeroSalesSkuSummaryRow[];
    filename: string;
  };
}): Promise<{ batchId: string; closedBatches: ZeroSalesClosedBatch[]; autoFilled: number; replyRequired: boolean }> {
  const replyRequired = input.replyRequired !== false;
  return withTransaction(async (client) => {
    // 重複上載防護：與插入同一個交易，避免「檢查後、插入前」被另一個請求穿過。
    // 注意這是軟檢查（不加 UNIQUE 約束），所以不會影響任何既有資料或歷史重複批次。
    if (input.force !== true) {
      // 週次以不分大小寫比對：手打成 2026-w47 亦算同一週，避免靜靜開多一個批次。
      const dup = await client.query<{
        id: string;
        week_label: string;
        created_at: string;
        same_week: boolean;
      }>(
        `SELECT id, week_label, created_at::text AS created_at, (lower(week_label) = lower($1)) AS same_week
           FROM zero_sales_batches
          WHERE lower(week_label) = lower($1) OR ($2 <> '' AND content_hash = $2)
          ORDER BY (lower(week_label) = lower($1)) DESC, created_at DESC
          LIMIT 1`,
        [input.weekLabel, input.contentHash ?? ''],
      );
      const existing = dup.rows[0];
      if (existing) {
        throw new ZeroSalesDuplicateBatchError(existing.same_week ? 'week' : 'file', {
          id: existing.id,
          week_label: existing.week_label,
          created_at: toHKString(existing.created_at),
        });
      }
    }

    const ins = await client.query<{ id: string }>(
      `INSERT INTO zero_sales_batches (week_label, note, row_count, store_count, content_hash, created_by, reply_required, reply_notice)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [
        input.weekLabel,
        input.note ?? '',
        input.rows.length,
        new Set(input.rows.map((r) => r.siteCode)).size,
        input.contentHash,
        input.createdBy,
        replyRequired,
        (input.replyNotice ?? '').trim(),
      ],
    );
    const batchId = ins.rows[0]!.id;
    for (const r of input.rows) {
      await client.query(
        `INSERT INTO zero_sales_items (batch_id, site_code, sku, payload)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (batch_id, site_code, sku) DO UPDATE SET payload = EXCLUDED.payload`,
        [batchId, r.siteCode, r.sku, JSON.stringify(r.data)],
      );
    }
    // By SKU 全公司匯總：同一個交易內寫入，失敗即整批回滾，
    // 避免出現「有批次、冇匯總」的半成品（店舖頁會靜靜少了那一行）。
    if (input.skuSummary && input.skuSummary.rows.length) {
      const written = await insertSkuSummary(client, batchId, input.skuSummary.rows);
      await client.query(
        'UPDATE zero_sales_batches SET sku_summary_rows = $1, sku_summary_filename = $2 WHERE id = $3',
        [written, input.skuSummary.filename ?? '', batchId],
      );
    }
    // 即時封存：新批次上載後，之前所有仍開放的批次立刻轉為唯讀。
    // 先插入新批次再封存其他批次，確保「新批次不會被自己封存」；但這一步不能取代
    // 上面的重複上載檢查 —— 兩個真正並行的上載在 READ COMMITTED 下互相看不見，
    // 仍可能同時保持開放。主要防線是前端停用按鈕 + 本函式開頭的同週次／同檔案檢查。
    const closed = await client.query<{ id: string; week_label: string; pending: string }>(
      `UPDATE zero_sales_batches b
          SET closed_at = now(), closed_by = $1, close_reason = 'auto'
        WHERE b.closed_at IS NULL AND b.id <> $2
    RETURNING b.id, b.week_label,
              (SELECT count(*)::text FROM zero_sales_items i
                WHERE i.batch_id = b.id AND i.status = 'pending') AS pending`,
      [input.createdBy, batchId],
    );

    // 新批次所有行預設 pending，可安全地為重複上榜 SKU 套用上一次的店舖回覆。
    // 呢個步驟只會改 pending 行，不會影響任何已回覆紀錄。
    // 「本週無須回覆」的週次不套用：店舖毋須逐條確認，套用只會製造無意義的 replied 紀錄。
    let autoFilled = 0;
    if (input.autoFillRepeats !== false && replyRequired) {
      const filled = await autoFillZeroSalesRepliesWithClient(client, batchId, false);
      autoFilled = filled?.applied ?? 0;
    }

    return {
      batchId,
      closedBatches: closed.rows.map((r) => ({
        id: r.id,
        week_label: r.week_label,
        pending: Number(r.pending ?? 0),
      })),
      autoFilled,
      replyRequired,
    };
  });
}

export interface ZeroSalesSkuSummaryImportResult {
  rows: number;
  dispatch_skus: number;
  matched_skus: number;
  /** 對不上的 SKU（前 20 個）：多數是新貨或已 cut，店舖頁該行不顯示全公司數字 */
  missing_skus: string[];
  /** 之前是否已有匯總（true = 這次取代舊檔） */
  replaced: boolean;
}

/**
 * 為「已存在」的批次補上／取代 By SKU 全公司匯總。
 *
 * 為什麼需要：批次上載時可能未附匯總（例如功能上線前已派發），
 * 或者附錯了一期。重新上載派發清單會建立新批次並即時封存舊批次，
 * 令已回覆紀錄變成歷史、未回覆的行變成「逾期」——所以補匯總必須走這條路。
 *
 * 只動 zero_sales_sku_summary，不碰任何回覆紀錄。
 */
export async function importSkuSummaryForBatch(input: {
  batchId: string;
  rows: ZeroSalesSkuSummaryRow[];
  filename: string;
}): Promise<ZeroSalesSkuSummaryImportResult | null> {
  return withTransaction(async (client) => {
    const batch = await client.query<{ id: string }>('SELECT id FROM zero_sales_batches WHERE id = $1', [input.batchId]);
    if (!batch.rows.length) return null;

    const dispatch = await client.query<{ sku: string }>(
      'SELECT DISTINCT sku FROM zero_sales_items WHERE batch_id = $1',
      [input.batchId],
    );
    const dispatchSkus = dispatch.rows.map((r) => r.sku);

    // 同一期再上載 = 取代（不是累加），否則新舊兩份數字混在一起會自相矛盾
    const existing = await client.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM zero_sales_sku_summary WHERE batch_id = $1',
      [input.batchId],
    );
    const replaced = Number(existing.rows[0]?.count ?? 0) > 0;
    await client.query('DELETE FROM zero_sales_sku_summary WHERE batch_id = $1', [input.batchId]);

    const written = await insertSkuSummary(client, input.batchId, input.rows);
    await client.query(
      'UPDATE zero_sales_batches SET sku_summary_rows = $1, sku_summary_filename = $2 WHERE id = $3',
      [written, input.filename, input.batchId],
    );

    const summarySkus = new Set(input.rows.map((r) => r.sku));
    const missing = dispatchSkus.filter((s) => !summarySkus.has(s));
    return {
      rows: written,
      dispatch_skus: dispatchSkus.length,
      matched_skus: dispatchSkus.length - missing.length,
      missing_skus: missing.slice(0, 20),
      replaced,
    };
  });
}

export async function listBatchItems(batchId: string, opts: { siteCode?: string; status?: string }): Promise<ZeroSalesItemRow[]> {
  const where = ['i.batch_id = $1'];
  const params: unknown[] = [batchId];
  if (opts.siteCode) { params.push(opts.siteCode); where.push(`i.site_code = $${params.length}`); }
  if (opts.status === 'pending' || opts.status === 'replied') { params.push(opts.status); where.push(`i.status = $${params.length}`); }
  const r = await query<ZeroSalesItemRow>(
    `SELECT i.*, b.week_label, b.reply_required, b.created_at AS batch_created_at, b.closed_at AS batch_closed_at
     FROM zero_sales_items i
     JOIN zero_sales_batches b ON b.id = i.batch_id
     WHERE ${where.join(' AND ')} ORDER BY i.site_code, i.sku LIMIT 2000`,
    params,
  );
  const mapped = r.rows.map((row) => ({
    ...row,
    payload: typeof row.payload === 'string' ? JSON.parse(row.payload as unknown as string) : (row.payload ?? {}),
    replied_at: row.replied_at ? toHKString(row.replied_at) : null,
    auto_filled_at: row.auto_filled_at ? toHKString(row.auto_filled_at as unknown as string) : null,
    auto_filled: Boolean(row.auto_filled_at),
    auto_filled_from_week: row.auto_filled_from_week ?? '',
    reply_limit: row.reply_limit ?? 2,
    batch_created_at: row.batch_created_at ? toHKString(row.batch_created_at as unknown as string) : undefined,
    batch_closed_at: row.batch_closed_at ? toHKString(row.batch_closed_at as unknown as string) : null,
    is_open: !row.batch_closed_at && row.reply_required !== false,
    batch_date: row.batch_created_at ? toHKDateString(row.batch_created_at as unknown as string) : undefined,
  }));
  return attachZeroSalesHistory(mapped);
}

interface ZeroSalesHistoryEntry {
  batch_id: string;
  site_code: string;
  sku: string;
  week_label: string;
  batch_created_at: string;
  status: string;
  reason_code: string | null;
  reason_label: string | null;
  reason_note: string;
  replied_at: string | null;
}

/**
 * 為每行附加跨批次重複資訊：截至該行所屬批次（含本行）的同店同 SKU 出現次數 + 上一次的週次/回覆。
 * 出現次數為「當時為止」而非全期總數：只計時間上不晚於本行的批次，舊週顯示「第幾次上榜」會逐週遞增（1、2、3…）。
 * 以 site 分組一次過查全量歷史，避免每行 N+1 查詢。
 */
async function attachZeroSalesHistory<T extends ZeroSalesItemRow>(items: T[]): Promise<T[]> {
  if (!items.length) return items;
  const skusBySite = new Map<string, Set<string>>();
  for (const it of items) {
    if (!it.site_code || !it.sku) continue;
    let set = skusBySite.get(it.site_code);
    if (!set) { set = new Set<string>(); skusBySite.set(it.site_code, set); }
    set.add(it.sku);
  }
  const historyByKey = new Map<string, ZeroSalesHistoryEntry[]>();
  for (const [siteCode, skuSet] of skusBySite) {
    const skus = [...skuSet];
    if (!skus.length) continue;
    const r = await query<ZeroSalesHistoryEntry>(
      `SELECT h.batch_id, h.site_code, h.sku, hb.week_label, hb.created_at AS batch_created_at,
              h.status, h.reason_code, h.reason_label, COALESCE(h.reason_note, '') AS reason_note, h.replied_at
         FROM zero_sales_items h
         JOIN zero_sales_batches hb ON hb.id = h.batch_id
        WHERE h.site_code = $1 AND h.sku = ANY($2::text[])
        ORDER BY h.sku, hb.created_at DESC, hb.id DESC`,
      [siteCode, skus],
    );
    for (const h of r.rows) {
      const key = `${h.site_code}|${h.sku}`;
      const list = historyByKey.get(key) ?? [];
      list.push(h);
      historyByKey.set(key, list);
    }
  }
  return items.map((it) => {
    const list = historyByKey.get(`${it.site_code}|${it.sku}`) ?? [];
    const idx = list.findIndex((h) => h.batch_id === it.batch_id);
    // 截至本行所屬批次（含本行）的累計出現次數：list 已按 created_at DESC（新→舊）排序，
    // 本行連同更舊的行數即「當時為止」次數；找不到本行（理論上不發生）則退回全期總數
    const occurrence_count = idx >= 0 ? list.length - idx : (list.length || 1);
    // 上一次 = 同 SKU 按時間排在現行之前的第一個；找不到（理論上不發生）則退回最新且非本行
    const prev = idx >= 0 ? (list[idx + 1] ?? null) : (list.find((h) => h.batch_id !== it.batch_id) ?? null);
    return {
      ...it,
      occurrence_count,
      is_repeat: occurrence_count >= 2,
      prev_week_label: prev?.week_label ?? null,
      prev_status: prev?.status ?? null,
      prev_reason_code: prev?.reason_code ?? null,
      prev_reason_label: prev?.reason_label ?? null,
      prev_reason_note: prev?.reason_note ?? '',
      prev_replied_at: prev?.replied_at ? toHKString(prev.replied_at) : null,
    };
  });
}

export interface ZeroSalesRepeatRow {
  site_code: string;
  shop: string;
  /** 店舖所屬 OM（以最新上載存貨報表為準；未設定時為空字串） */
  om: string;
  sku: string;
  brand: string;
  sku_desc: string;
  occurrence_count: number;
  pending_count: number;
  replied_count: number;
  weeks: string[];
  first_seen: string;
  last_seen: string;
  last_week_label: string;
  last_status: string;
  last_reason_label: string;
  last_reason_note: string;
  last_replied_at: string | null;
}

export interface ZeroSalesRepeatFilter {
  siteCode?: string;
  /** 模糊搜尋 SKU / Site Code */
  q?: string;
  /** 最少出現次數，預設 2（連續兩週即命中，不要求必須相鄰） */
  minCount?: number;
  limit?: number;
}

/** 後台重複上榜統計：同店同 SKU 跨批次出現 ≥ minCount，按次數倒序（匯出最多 5000 行；API 只允許 500） */
export async function listZeroSalesRepeats(filter: ZeroSalesRepeatFilter = {}): Promise<ZeroSalesRepeatRow[]> {
  const minCount = Math.min(20, Math.max(2, Math.floor(filter.minCount ?? 2) || 2));
  const limit = Math.min(5000, Math.max(1, Math.floor(filter.limit ?? 200) || 200));
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.siteCode) {
    params.push(filter.siteCode);
    where.push(`i.site_code = $${params.length}`);
  }
  if (filter.q) {
    params.push(`%${filter.q}%`);
    where.push(`(i.sku ILIKE $${params.length} OR i.site_code ILIKE $${params.length})`);
  }
  params.push(minCount);
  const havingParam = `$${params.length}`;
  params.push(limit);
  const limitParam = `$${params.length}`;
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const r = await query<{
    site_code: string;
    shop: string;
    om: string;
    sku: string;
    brand: string;
    sku_desc: string;
    occurrence_count: string;
    pending_count: string;
    replied_count: string;
    weeks: string[];
    first_seen_raw: string;
    last_seen_raw: string;
    last_week_label: string;
    last_status: string;
    last_reason_label: string;
    last_reason_note: string;
    last_replied_raw: string | null;
  }>(
    `SELECT i.site_code, COALESCE(MAX(s.shop), '') AS shop,
            COALESCE(MAX(NULLIF(BTRIM(s.om), '')), '') AS om, i.sku,
            COUNT(*)::text AS occurrence_count,
            COUNT(*) FILTER (WHERE i.status = 'pending')::text AS pending_count,
            COUNT(*) FILTER (WHERE i.status = 'replied')::text AS replied_count,
            ARRAY_AGG(b.week_label ORDER BY b.created_at DESC) AS weeks,
            MIN(b.created_at)::text AS first_seen_raw,
            MAX(b.created_at)::text AS last_seen_raw,
            (ARRAY_AGG(b.week_label ORDER BY b.created_at DESC))[1] AS last_week_label,
            (ARRAY_AGG(i.status ORDER BY b.created_at DESC))[1] AS last_status,
            (ARRAY_AGG(COALESCE(i.reason_label, '') ORDER BY b.created_at DESC))[1] AS last_reason_label,
            (ARRAY_AGG(COALESCE(i.reason_note, '') ORDER BY b.created_at DESC))[1] AS last_reason_note,
            (ARRAY_AGG(i.payload->>'Brand' ORDER BY b.created_at DESC))[1] AS brand,
            (ARRAY_AGG(i.payload->>'SKU Desc' ORDER BY b.created_at DESC))[1] AS sku_desc,
            (ARRAY_AGG(i.replied_at ORDER BY b.created_at DESC))[1]::text AS last_replied_raw
       FROM zero_sales_items i
       JOIN zero_sales_batches b ON b.id = i.batch_id
       LEFT JOIN stores s ON s.site_code = i.site_code
      ${whereSql}
      GROUP BY i.site_code, i.sku
     HAVING COUNT(*) >= ${havingParam}
      ORDER BY COUNT(*) DESC, MAX(b.created_at) DESC
      LIMIT ${limitParam}`,
    params,
  );
  const effectiveOmBySite = await getEffectiveOmBySite();
  return r.rows.map((row) => ({
    site_code: row.site_code,
    shop: row.shop ?? '',
    om: effectiveOmBySite.get(row.site_code.toUpperCase())?.om ?? row.om ?? '',
    sku: row.sku,
    brand: row.brand ?? '',
    sku_desc: row.sku_desc ?? '',
    occurrence_count: Number(row.occurrence_count ?? 0),
    pending_count: Number(row.pending_count ?? 0),
    replied_count: Number(row.replied_count ?? 0),
    weeks: row.weeks ?? [],
    first_seen: row.first_seen_raw ? toHKDateString(row.first_seen_raw) : '',
    last_seen: row.last_seen_raw ? toHKDateString(row.last_seen_raw) : '',
    last_week_label: row.last_week_label ?? '',
    last_status: row.last_status ?? '',
    last_reason_label: row.last_reason_label ?? '',
    last_reason_note: row.last_reason_note ?? '',
    last_replied_at: row.last_replied_raw ? toHKString(row.last_replied_raw) : null,
  }));
}

export interface ZeroSalesRepeatSkuRow {
  sku: string;
  brand: string;
  sku_desc: string;
  /** 該 SKU 主要 Buyer（取最新一行的 Buyer，跨店通常一致；不一致時取最新） */
  buyer: string;
  /** 有重複上榜（同店同 SKU ≥ minCount）的店舖數 */
  repeat_store_count: number;
  /** 曾上榜（至少一次）的店舖數 */
  listed_store_count: number;
  /** 重複店數 ÷ 曾上榜店數（0–1） */
  repeat_rate: number;
  /** 屬重複組的行數 */
  repeat_rows: number;
  /** 全部行數（所有店舖所有週次） */
  total_rows: number;
  /** 單店最高上榜次數 */
  max_occurrence: number;
  pending_count: number;
  replied_count: number;
  last_week_label: string;
  last_seen: string;
}

export interface ZeroSalesRepeatSkuFilter {
  siteCode?: string;
  /** 模糊搜尋 SKU */
  q?: string;
  /** 按 Buyer 模糊篩選（payload Buyer 欄） */
  buyer?: string;
  /** 同店同 SKU 最少出現次數，預設 2 */
  minCount?: number;
  limit?: number;
}

/**
 * 跨店重複上榜 SKU 排行：同一 SKU 在多間店舖各自重複上榜（同店同 SKU ≥ minCount）。
 * 用於分辨「SKU 問題」與「店舖問題」：重複店數越多、重複率越高，
 * 越可能是 SKU 本身（陳列／價格／推廣／季節性）而非個別店舖執行問題。
 * 以重複店數倒序，再按重複行數、總行數倒序。
 */
export async function listZeroSalesRepeatSkus(
  filter: ZeroSalesRepeatSkuFilter = {},
): Promise<ZeroSalesRepeatSkuRow[]> {
  const minCount = Math.min(20, Math.max(2, Math.floor(filter.minCount ?? 2) || 2));
  const limit = Math.min(100, Math.max(1, Math.floor(filter.limit ?? 10) || 10));
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.siteCode) {
    params.push(filter.siteCode);
    where.push(`i.site_code = $${params.length}`);
  }
  if (filter.q) {
    params.push(`%${filter.q}%`);
    where.push(`i.sku ILIKE $${params.length}`);
  }
  if (filter.buyer) {
    params.push(`%${filter.buyer}%`);
    where.push(`COALESCE(i.payload->>'Buyer', '') ILIKE $${params.length}`);
  }
  params.push(minCount);
  const minParam = `$${params.length}`;
  params.push(limit);
  const limitParam = `$${params.length}`;
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const r = await query<{
    sku: string;
    brand: string | null;
    sku_desc: string | null;
    buyer: string | null;
    repeat_store_count: number;
    listed_store_count: number;
    repeat_rows: number;
    total_rows: number;
    max_occurrence: number;
    pending_count: number;
    replied_count: number;
    last_week_label: string | null;
    last_seen_raw: string | null;
  }>(
    `WITH pair AS (
       SELECT i.site_code, i.sku,
              COUNT(*)::int AS occ,
              COUNT(*) FILTER (WHERE i.status = 'pending')::int AS pending_count,
              COUNT(*) FILTER (WHERE i.status = 'replied')::int AS replied_count,
              MAX(b.created_at) AS last_seen,
              (ARRAY_AGG(b.week_label ORDER BY b.created_at DESC))[1] AS last_week_label,
              (ARRAY_AGG(COALESCE(i.payload->>'Brand', '') ORDER BY b.created_at DESC))[1] AS brand,
              (ARRAY_AGG(COALESCE(i.payload->>'SKU Desc', '') ORDER BY b.created_at DESC))[1] AS sku_desc,
              (ARRAY_AGG(COALESCE(i.payload->>'Buyer', '') ORDER BY b.created_at DESC))[1] AS buyer
         FROM zero_sales_items i
         JOIN zero_sales_batches b ON b.id = i.batch_id
        ${whereSql}
        GROUP BY i.site_code, i.sku
     ),
     rollup AS (
       SELECT p.sku,
              COUNT(*) FILTER (WHERE p.occ >= ${minParam})::int AS repeat_store_count,
              COUNT(*)::int AS listed_store_count,
              COALESCE(SUM(p.occ) FILTER (WHERE p.occ >= ${minParam}), 0)::int AS repeat_rows,
              SUM(p.occ)::int AS total_rows,
              (MAX(p.occ) FILTER (WHERE p.occ >= ${minParam}))::int AS max_occurrence,
              COALESCE(SUM(p.pending_count) FILTER (WHERE p.occ >= ${minParam}), 0)::int AS pending_count,
              COALESCE(SUM(p.replied_count) FILTER (WHERE p.occ >= ${minParam}), 0)::int AS replied_count,
              (MAX(p.last_seen) FILTER (WHERE p.occ >= ${minParam}))::text AS last_seen_raw,
              (ARRAY_AGG(p.last_week_label ORDER BY p.last_seen DESC) FILTER (WHERE p.occ >= ${minParam}))[1] AS last_week_label,
              (ARRAY_AGG(p.brand ORDER BY p.last_seen DESC) FILTER (WHERE p.occ >= ${minParam}))[1] AS brand,
              (ARRAY_AGG(p.sku_desc ORDER BY p.last_seen DESC) FILTER (WHERE p.occ >= ${minParam}))[1] AS sku_desc,
              (ARRAY_AGG(p.buyer ORDER BY p.last_seen DESC) FILTER (WHERE p.occ >= ${minParam}))[1] AS buyer
         FROM pair p
        GROUP BY p.sku
       HAVING COUNT(*) FILTER (WHERE p.occ >= ${minParam}) >= 1
     )
     SELECT sku, brand, sku_desc, buyer, repeat_store_count, listed_store_count,
            repeat_rows, total_rows, max_occurrence, pending_count, replied_count,
            last_week_label, last_seen_raw
       FROM rollup
      ORDER BY repeat_store_count DESC, repeat_rows DESC, total_rows DESC, sku
      LIMIT ${limitParam}`,
    params,
  );
  return r.rows.map((row) => {
    const repeatStoreCount = Number(row.repeat_store_count ?? 0);
    const listedStoreCount = Number(row.listed_store_count ?? 0);
    return {
      sku: row.sku,
      brand: row.brand ?? '',
      sku_desc: row.sku_desc ?? '',
      buyer: row.buyer ?? '',
      repeat_store_count: repeatStoreCount,
      listed_store_count: listedStoreCount,
      repeat_rate: listedStoreCount > 0 ? repeatStoreCount / listedStoreCount : 0,
      repeat_rows: Number(row.repeat_rows ?? 0),
      total_rows: Number(row.total_rows ?? 0),
      max_occurrence: Number(row.max_occurrence ?? 0),
      pending_count: Number(row.pending_count ?? 0),
      replied_count: Number(row.replied_count ?? 0),
      last_week_label: row.last_week_label ?? '',
      last_seen: row.last_seen_raw ? toHKDateString(row.last_seen_raw) : '',
    };
  });
}

export async function listMyItems(siteCode: string, opts: { status?: string; batchId?: string }): Promise<ZeroSalesItemRow[]> {
  const where = ['i.site_code = $1'];  const params: unknown[] = [siteCode];
  if (opts.status === 'pending' || opts.status === 'replied') { params.push(opts.status); where.push(`i.status = $${params.length}`); }
  if (opts.batchId) { params.push(opts.batchId); where.push(`i.batch_id = $${params.length}`); }
  const r = await query<ZeroSalesItemRow & {
    co_present?: boolean;
    co_carry_shops?: unknown;
    co_zero_sale_shops?: unknown;
    co_sold_qty_p90d?: unknown;
    co_monthly_sold?: unknown;
    co_net_sales_p90d?: unknown;
  }>(
    `SELECT i.*, b.week_label, b.reply_required, b.created_at AS batch_created_at, b.closed_at AS batch_closed_at,
            (s.sku IS NOT NULL) AS co_present,
            s.carry_shops AS co_carry_shops,
            s.zero_sale_shops AS co_zero_sale_shops,
            s.sold_qty_p90d AS co_sold_qty_p90d,
            s.monthly_sold AS co_monthly_sold,
            s.net_sales_p90d AS co_net_sales_p90d
     FROM zero_sales_items i
     JOIN zero_sales_batches b ON b.id = i.batch_id
     LEFT JOIN zero_sales_sku_summary s ON s.batch_id = i.batch_id AND s.sku = i.sku
     WHERE ${where.join(' AND ')}
     ORDER BY b.created_at DESC,
              CASE WHEN i.status = 'pending' THEN 0 ELSE 1 END,
              i.sku
     LIMIT 1000`,
    params,
  );
  const mapped = r.rows.map((row) => {
    // 拆走 join 用的原始欄，避免未經整理的 co_* 欄位外洩到 API 回應
    const {
      co_present, co_carry_shops, co_zero_sale_shops, co_sold_qty_p90d, co_monthly_sold, co_net_sales_p90d,
      ...base
    } = row;
    return {
      ...base,
      payload: typeof base.payload === 'string' ? JSON.parse(base.payload as unknown as string) : (base.payload ?? {}),
      replied_at: base.replied_at ? toHKString(base.replied_at) : null,
      auto_filled_at: base.auto_filled_at ? toHKString(base.auto_filled_at as unknown as string) : null,
      auto_filled: Boolean(base.auto_filled_at),
      auto_filled_from_week: base.auto_filled_from_week ?? '',
      reply_limit: base.reply_limit ?? 2,
      batch_created_at: base.batch_created_at ? toHKString(base.batch_created_at as unknown as string) : undefined,
      batch_closed_at: base.batch_closed_at ? toHKString(base.batch_closed_at as unknown as string) : null,
      is_open: !base.batch_closed_at && base.reply_required !== false,
      batch_date: base.batch_created_at ? toHKDateString(base.batch_created_at as unknown as string) : undefined,
      // 只在該期確有 By SKU 匯總、且此 SKU 對得上時才回傳；否則 null（前端不顯示，不補 0）
      company: co_present
        ? {
          carry_shops: numOrNull(co_carry_shops),
          zero_sale_shops: numOrNull(co_zero_sale_shops),
          sold_qty_p90d: numOrNull(co_sold_qty_p90d),
          monthly_sold: numOrNull(co_monthly_sold),
          net_sales_p90d: numOrNull(co_net_sales_p90d),
        }
        : null,
    };
  });
  return attachZeroSalesHistory(mapped);
}

/**
 * 店舖導覽徽章用：本店「仍然可以回覆」的未回覆 SKU 數。
 *
 * 口徑與店舖頁列表一致——只計仍開放的週次（未封存）且需要回覆；
 * 已封存或設為「本週無須回覆」的週次不計，因為店舖根本無法回覆，
 * 顯示出來只會變成永遠清不掉的數字。
 */
export async function countMyPendingItems(siteCode: string): Promise<number> {
  const r = await query<{ count: string }>(
    `SELECT count(*)::text AS count
       FROM zero_sales_items i
       JOIN zero_sales_batches b ON b.id = i.batch_id
      WHERE i.site_code = $1
        AND i.status = 'pending'
        AND b.closed_at IS NULL
        AND b.reply_required`,
    [siteCode],
  );
  return Number(r.rows[0]?.count ?? 0);
}

/**
 * OM 版：一次取得多間店舖的零銷售行（site codes 由呼叫者按登入 OM 強制帶入）。
 * 篩選與店舖版一致：batch / site / status / 搜尋 SKU、Brand、描述。
 */
export async function listItemsForSites(
  siteCodes: string[],
  opts: { status?: string; batchId?: string; siteCode?: string; q?: string; limit?: number } = {},
): Promise<ZeroSalesItemRow[]> {
  if (!siteCodes.length) return [];
  const where = ['i.site_code = ANY($1::text[])'];
  const params: unknown[] = [siteCodes];
  if (opts.batchId) {
    params.push(opts.batchId);
    where.push(`i.batch_id = $${params.length}`);
  }
  if (opts.siteCode) {
    params.push(opts.siteCode);
    where.push(`i.site_code = $${params.length}`);
  }
  if (opts.status === 'pending' || opts.status === 'replied') {
    params.push(opts.status);
    where.push(`i.status = $${params.length}`);
  }
  const q = (opts.q ?? '').trim();
  if (q) {
    params.push(`%${q}%`);
    where.push(
      `(i.sku ILIKE $${params.length} OR COALESCE(i.payload->>'Brand', '') ILIKE $${params.length} OR COALESCE(i.payload->>'SKU Desc', '') ILIKE $${params.length})`,
    );
  }
  const limit = Math.min(5000, Math.max(1, Math.floor(opts.limit ?? 3000) || 3000));
  params.push(limit);
  const r = await query<ZeroSalesItemRow>(
    `SELECT i.*, b.week_label, b.reply_required, b.created_at AS batch_created_at, b.closed_at AS batch_closed_at
       FROM zero_sales_items i
       JOIN zero_sales_batches b ON b.id = i.batch_id
      WHERE ${where.join(' AND ')}
      ORDER BY b.created_at DESC,
               CASE WHEN i.status = 'pending' THEN 0 ELSE 1 END,
               i.site_code, i.sku
      LIMIT $${params.length}`,
    params,
  );
  const mapped = r.rows.map((row) => ({
    ...row,
    payload: typeof row.payload === 'string' ? JSON.parse(row.payload as unknown as string) : (row.payload ?? {}),
    replied_at: row.replied_at ? toHKString(row.replied_at) : null,
    auto_filled_at: row.auto_filled_at ? toHKString(row.auto_filled_at as unknown as string) : null,
    auto_filled: Boolean(row.auto_filled_at),
    auto_filled_from_week: row.auto_filled_from_week ?? '',
    reply_limit: row.reply_limit ?? 2,
    batch_created_at: row.batch_created_at ? toHKString(row.batch_created_at as unknown as string) : undefined,
    batch_closed_at: row.batch_closed_at ? toHKString(row.batch_closed_at as unknown as string) : null,
    is_open: !row.batch_closed_at && row.reply_required !== false,
    batch_date: row.batch_created_at ? toHKDateString(row.batch_created_at as unknown as string) : undefined,
  }));
  return attachZeroSalesHistory(mapped);
}

export class ZeroSalesReplyError extends Error {}

/** 店舖嘗試回覆已封存的週次：不可再寫入，前端應引導到最新一週 */
export class ZeroSalesBatchClosedError extends ZeroSalesReplyError {
  constructor(message: string) {
    super(message);
    this.name = 'ZeroSalesBatchClosedError';
  }
}

/** 店舖嘗試回覆「本週無須回覆」的週次：只供參考，不應視為錯誤操作（前端靜默轉為唯讀） */
export class ZeroSalesReplyNotRequiredError extends ZeroSalesReplyError {
  constructor(message: string) {
    super(message);
    this.name = 'ZeroSalesReplyNotRequiredError';
  }
}

/** 店舖可見的週次清單：只包含曾派發給該店的行，按新到舊排（預設選最新一個開放的週次） */
export interface ZeroSalesMyBatchRow {
  id: string;
  week_label: string;
  created_at: string;
  closed_at: string | null;
  /** 是否需要店舖回覆；false = 本週無須回覆（只顯示 Top 10 清單） */
  reply_required: boolean;
  /** 給店舖看的說明（空白 = 前端用預設文案） */
  reply_notice: string;
  is_archived: boolean;
  /** 現時可否回覆 = 未封存 AND 需要回覆 */
  is_open: boolean;
  total: number;
  replied: number;
  /** 未回覆數：無須回覆的週次恆為 0，避免變成清不完的待辦 */
  pending: number;
}

export async function listMyBatches(siteCode: string): Promise<ZeroSalesMyBatchRow[]> {
  const r = await query<Omit<ZeroSalesMyBatchRow, 'is_open' | 'is_archived' | 'reply_required' | 'reply_notice'> & {
    reply_required: boolean | null;
    reply_notice: string | null;
  }>(
    `SELECT b.id, b.week_label, b.created_at, b.closed_at, b.reply_required, b.reply_notice,
            count(*)::int AS total,
            count(*) FILTER (WHERE i.status = 'replied')::int AS replied,
            count(*) FILTER (WHERE i.status = 'pending')::int AS pending
       FROM zero_sales_batches b
       JOIN zero_sales_items i ON i.batch_id = b.id AND i.site_code = $1
      GROUP BY b.id, b.week_label, b.created_at, b.closed_at, b.reply_required, b.reply_notice
      ORDER BY b.created_at DESC LIMIT 52`,
    [siteCode],
  );
  return r.rows.map((b) => {
    const replyRequired = b.reply_required !== false;
    return {
      ...b,
      created_at: toHKString(b.created_at),
      closed_at: b.closed_at ? toHKString(b.closed_at) : null,
      reply_required: replyRequired,
      reply_notice: b.reply_notice ?? '',
      is_archived: Boolean(b.closed_at),
      is_open: !b.closed_at && replyRequired,
      pending: replyRequired ? b.pending : 0,
    };
  });
}

/** OM 版：只回傳涉及該 OM 店舖的週次，計數亦只計其店舖。 */
export async function listBatchesForSites(siteCodes: string[]): Promise<ZeroSalesMyBatchRow[]> {
  if (!siteCodes.length) return [];
  const r = await query<Omit<ZeroSalesMyBatchRow, 'is_open' | 'is_archived' | 'reply_required' | 'reply_notice'> & {
    reply_required: boolean | null;
    reply_notice: string | null;
  }>(
    `SELECT b.id, b.week_label, b.created_at, b.closed_at, b.reply_required, b.reply_notice,
            count(*)::int AS total,
            count(*) FILTER (WHERE i.status = 'replied')::int AS replied,
            count(*) FILTER (WHERE i.status = 'pending')::int AS pending
       FROM zero_sales_batches b
       JOIN zero_sales_items i ON i.batch_id = b.id AND i.site_code = ANY($1::text[])
      GROUP BY b.id, b.week_label, b.created_at, b.closed_at, b.reply_required, b.reply_notice
      ORDER BY b.created_at DESC LIMIT 52`,
    [siteCodes],
  );
  return r.rows.map((b) => {
    const replyRequired = b.reply_required !== false;
    return {
      ...b,
      created_at: toHKString(b.created_at),
      closed_at: b.closed_at ? toHKString(b.closed_at) : null,
      reply_required: replyRequired,
      reply_notice: b.reply_notice ?? '',
      is_archived: Boolean(b.closed_at),
      is_open: !b.closed_at && replyRequired,
      pending: replyRequired ? b.pending : 0,
    };
  });
}

/**
 * 店舖「沒有回覆次數」統計（店舖端 Dashboard 用）。
 *
 * 口徑（刻意與店舖頁其他地方一致，避免同一頁出現兩個數字）：
 *  - 只計「已封存 + 需要回覆」的週次＝已定案，店舖再無機會補做。
 *  - 該週封存時仍有 pending 行 → 計 1 次「沒回覆」（部分或全部）。
 *  - 未封存的最新一週不計次數（仍可回覆），另以 open_pending 顯示。
 *  - 「本週無須回覆」的週次完全不計（分母、次數、連續紀錄都不計）。
 *  - 管理員代填／系統自動套用會令 pending 減少，統計會隨之改善（＝最終沒有回覆）。
 */
export type ZeroSalesReplyWeekStatus =
  | 'replied'
  | 'partial'
  | 'missed'
  | 'open_pending'
  | 'not_required';

export interface ZeroSalesReplyWeek {
  batch_id: string;
  week_label: string;
  /** 派發日期（HKT，YYYY-MM-DD） */
  date: string;
  reply_required: boolean;
  is_archived: boolean;
  total: number;
  replied: number;
  pending: number;
  status: ZeroSalesReplyWeekStatus;
}

export interface ZeroSalesReplyStats {
  site_code: string;
  /** 新到舊（與店舖頁的週次下拉一致） */
  weeks: ZeroSalesReplyWeek[];
  summary: {
    /** 視窗內派發過的週次數（含無須回覆） */
    window_weeks: number;
    /** 已定案（已封存 + 需要回覆）的週次數 */
    finalized_weeks: number;
    missed_weeks: number;
    missed_full_weeks: number;
    missed_partial_weeks: number;
    replied_weeks: number;
    /** 由最近一個已定案週次倒數，連續沒回覆的週次數 */
    streak: number;
    items_required: number;
    items_replied: number;
    items_missed: number;
    /** 0–1；沒有任何已定案週次時為 null（不是 0%） */
    reply_rate: number | null;
    last_missed_week: string;
    last_missed_date: string;
    /** 仍未封存而尚待回覆的週次（沒有則為空字串） */
    open_week: string;
    open_pending: number;
    open_total: number;
  };
}

export async function getMyReplyStats(siteCode: string): Promise<ZeroSalesReplyStats> {
  const batches = await listMyBatches(siteCode);

  const weeks: ZeroSalesReplyWeek[] = batches.map((b) => {
    const total = Number(b.total ?? 0);
    const replied = Number(b.replied ?? 0);
    const pending = Number(b.pending ?? 0);
    const isArchived = Boolean(b.is_archived);
    let status: ZeroSalesReplyWeekStatus;
    if (b.reply_required === false) status = 'not_required';
    else if (!isArchived) status = pending > 0 ? 'open_pending' : 'replied';
    else if (pending === 0) status = 'replied';
    else if (replied === 0) status = 'missed';
    else status = 'partial';
    return {
      batch_id: b.id,
      week_label: b.week_label,
      date: String(b.created_at ?? '').slice(0, 10),
      reply_required: b.reply_required !== false,
      is_archived: isArchived,
      total,
      replied,
      pending,
      status,
    };
  });

  const finalized = weeks.filter((w) => w.reply_required && w.is_archived && w.status !== 'not_required');
  const missed = finalized.filter((w) => w.pending > 0);
  const openWeek = weeks.find((w) => w.status === 'open_pending')
    ?? weeks.find((w) => w.reply_required && !w.is_archived)
    ?? null;

  let streak = 0;
  for (const week of finalized) { // weeks 已由新到舊
    if (week.pending > 0) streak += 1;
    else break;
  }

  const itemsRequired = finalized.reduce((sum, w) => sum + w.total, 0);
  const itemsReplied = finalized.reduce((sum, w) => sum + w.replied, 0);
  const itemsMissed = finalized.reduce((sum, w) => sum + w.pending, 0);
  const lastMissed = missed[0] ?? null;

  return {
    site_code: siteCode,
    weeks,
    summary: {
      window_weeks: weeks.length,
      finalized_weeks: finalized.length,
      missed_weeks: missed.length,
      missed_full_weeks: missed.filter((w) => w.replied === 0).length,
      missed_partial_weeks: missed.filter((w) => w.replied > 0).length,
      replied_weeks: finalized.filter((w) => w.pending === 0).length,
      streak,
      items_required: itemsRequired,
      items_replied: itemsReplied,
      items_missed: itemsMissed,
      reply_rate: itemsRequired > 0 ? itemsReplied / itemsRequired : null,
      last_missed_week: lastMissed ? lastMissed.week_label : '',
      last_missed_date: lastMissed ? lastMissed.date : '',
      open_week: openWeek ? openWeek.week_label : '',
      open_pending: openWeek ? openWeek.pending : 0,
      open_total: openWeek ? openWeek.total : 0,
    },
  };
}

/* ---------- 後台：各店「沒回覆次數」（全歷史，由第一次至最新） ---------- */

export interface ZeroSalesStoreNoReplyRow {
  site_code: string;
  shop: string;
  om: string;
  /** 該店有派發、需要回覆且已封存的週次數（＝次數的分母） */
  required_weeks: number;
  /** 已封存週次中，封存時仍有 pending 的週次數（部分或全部，每週計 1 次） */
  missed_weeks: number;
  missed_full_weeks: number;
  missed_partial_weeks: number;
  replied_weeks: number;
  /** 已封存週次的派發 SKU 合計 */
  items_required: number;
  items_missed: number;
  /** 0–1；沒有已封存週次時為 null（不是 0%） */
  reply_rate: number | null;
  /** 由最近一個已封存週次倒數，連續沒回覆的週次數 */
  streak: number;
  last_missed_week: string;
  last_missed_date: string;
  first_week: string;
  last_week: string;
  /** 最近一個已封存週次的結果 */
  latest_result: 'missed' | 'replied' | 'none';
  /** 仍未封存的週次（仍可回覆，不計入次數） */
  open_week: string;
  open_pending: number;
  open_total: number;
}

export interface ZeroSalesNoReplyReport {
  /** 全部派發批次（含無須回覆）的最早／最新週次 */
  first_week: string;
  first_date: string;
  last_week: string;
  last_date: string;
  batches_total: number;
  batches_required: number;
  batches_no_reply: number;
  open_batch: { week_label: string; date: string; pending: number; stores: number } | null;
  store_count: number;
  missed_total: number;
  missed_full_total: number;
  as_of: string;
  stores: ZeroSalesStoreNoReplyRow[];
}

/**
 * 各店沒回覆次數（後台，全歷史）。
 *
 * 口徑與店舖端 Dashboard 一致，但**不設 52 週窗口**，由第一個批次到最新批次：
 *  - 只計「需要回覆 + 已封存」的週次（已定案，店舖再無機會補做）。
 *  - 該週封存時仍有 pending 行 → 計 1 次（部分或全部同樣 1 次，另分開呈現）。
 *  - 最新未封存週次不計次數，另以 open_pending 顯示（仍可回覆）。
 *  - 「本週無須回覆」批次完全排除（不計分母、不計次數、不計連續）。
 *  - 管理員代填／系統自動套用會令 pending 減少，統計會隨之改善（＝最終沒有回覆）。
 */
export async function getZeroSalesNoReplyByStore(): Promise<ZeroSalesNoReplyReport> {
  const [batchRes, weekRes, nameRes, storeRes, omMap] = await Promise.all([
    query<{ id: string; week_label: string; closed_at: string | null; reply_required: boolean | null; created_at: string | Date }>(
      `SELECT id, week_label, closed_at, reply_required, created_at
         FROM zero_sales_batches
        ORDER BY created_at ASC, id ASC`,
    ),
    query<{ batch_id: string; site_code: string; total: number; replied: number; pending: number }>(
      `SELECT i.batch_id,
              i.site_code,
              count(*)::int AS total,
              count(*) FILTER (WHERE i.status = 'replied')::int AS replied,
              count(*) FILTER (WHERE i.status = 'pending')::int AS pending
         FROM zero_sales_items i
        GROUP BY i.batch_id, i.site_code`,
    ),
    // 店名：每店取「最近一次派發」的 Shop Name（避免舊名稱蓋新名稱）
    query<{ site_code: string; shop: string }>(
      `SELECT DISTINCT ON (i.site_code)
              i.site_code,
              BTRIM(COALESCE(i.payload->>'Shop Name', '')) AS shop
         FROM zero_sales_items i
         JOIN zero_sales_batches b ON b.id = i.batch_id
        ORDER BY i.site_code, b.created_at DESC, i.created_at DESC`,
    ),
    query<{ site_code: string; shop: string; om: string }>(
      `SELECT site_code, BTRIM(COALESCE(shop, '')) AS shop, BTRIM(COALESCE(om, '')) AS om FROM stores`,
    ),
    getEffectiveOmBySite(),
  ]);

  const batchMap = new Map<string, { week: string; date: string; createdAt: string; archived: boolean; required: boolean }>();
  for (const b of batchRes.rows) {
    batchMap.set(b.id, {
      week: b.week_label,
      date: toHKString(b.created_at).slice(0, 10),
      createdAt: toHKString(b.created_at),
      archived: Boolean(b.closed_at),
      required: b.reply_required !== false,
    });
  }

  const shopByBatch = new Map(nameRes.rows.map((r) => [r.site_code.toUpperCase(), r.shop]));
  const storeByCode = new Map(storeRes.rows.map((r) => [r.site_code.toUpperCase(), r]));

  /** 每店累積：已封存週次（按時間）＋ 仍未封存的週次 */
  const acc = new Map<string, {
    site: string;
    weeks: Array<{ week: string; date: string; createdAt: string; total: number; replied: number; pending: number }>;
    openWeek: string;
    openDate: string;
    openCreatedAt: string;
    openPending: number;
    openTotal: number;
  }>();

  for (const r of weekRes.rows) {
    const batch = batchMap.get(r.batch_id);
    if (!batch || !batch.required) continue; // 無須回覆週次：完全不計
    const site = String(r.site_code || '').trim().toUpperCase();
    if (!site) continue;
    let row = acc.get(site);
    if (!row) {
      row = { site, weeks: [], openWeek: '', openDate: '', openCreatedAt: '', openPending: 0, openTotal: 0 };
      acc.set(site, row);
    }
    const total = Number(r.total ?? 0);
    const replied = Number(r.replied ?? 0);
    const pending = Number(r.pending ?? 0);
    if (batch.archived) {
      row.weeks.push({ week: batch.week, date: batch.date, createdAt: batch.createdAt, total, replied, pending });
      continue;
    }
    // 正常只會有一個開放批次；若歷史資料有多個，取最新（與店舖頁「最新一週」一致）
    if (batch.createdAt >= row.openCreatedAt) {
      row.openWeek = batch.week;
      row.openDate = batch.date;
      row.openCreatedAt = batch.createdAt;
      row.openPending = pending;
      row.openTotal = total;
    }
  }

  const stores: ZeroSalesStoreNoReplyRow[] = [];
  for (const row of acc.values()) {
    const weeks = row.weeks
      .slice()
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.week.localeCompare(b.week));
    if (!weeks.length && !row.openTotal) continue; // 只有派發、但從未需要回覆 → 不列

    const missedWeeks = weeks.filter((w) => w.pending > 0);
    const itemsRequired = weeks.reduce((sum, w) => sum + w.total, 0);
    const itemsMissed = weeks.reduce((sum, w) => sum + w.pending, 0);
    let streak = 0;
    for (let i = weeks.length - 1; i >= 0; i -= 1) {
      if (weeks[i]!.pending > 0) streak += 1;
      else break;
    }
    const lastMissed = missedWeeks[missedWeeks.length - 1] ?? null;
    const latest = weeks[weeks.length - 1] ?? null;

    stores.push({
      site_code: row.site,
      shop: shopByBatch.get(row.site) || storeByCode.get(row.site)?.shop || '',
      om: omMap.get(row.site)?.om || storeByCode.get(row.site)?.om || '',
      required_weeks: weeks.length,
      missed_weeks: missedWeeks.length,
      missed_full_weeks: missedWeeks.filter((w) => w.replied === 0).length,
      missed_partial_weeks: missedWeeks.filter((w) => w.replied > 0).length,
      replied_weeks: weeks.length - missedWeeks.length,
      items_required: itemsRequired,
      items_missed: itemsMissed,
      reply_rate: itemsRequired > 0 ? (itemsRequired - itemsMissed) / itemsRequired : null,
      streak,
      last_missed_week: lastMissed ? lastMissed.week : '',
      last_missed_date: lastMissed ? lastMissed.date : '',
      first_week: weeks[0]?.week ?? '',
      last_week: latest?.week ?? '',
      latest_result: latest ? (latest.pending > 0 ? 'missed' : 'replied') : 'none',
      open_week: row.openWeek,
      open_pending: row.openPending,
      open_total: row.openTotal,
    });
  }

  stores.sort((a, b) => b.missed_weeks - a.missed_weeks
    || b.items_missed - a.items_missed
    || a.site_code.localeCompare(b.site_code));

  const batches = batchRes.rows;
  const first = batches[0] ?? null;
  const last = batches[batches.length - 1] ?? null;
  const openRow = batches
    .filter((b) => !b.closed_at && b.reply_required !== false)
    .sort((a, b) => toHKString(b.created_at).localeCompare(toHKString(a.created_at)))[0] ?? null;

  let openBatch: ZeroSalesNoReplyReport['open_batch'] = null;
  if (openRow) {
    const slices = weekRes.rows.filter((r) => r.batch_id === openRow.id);
    openBatch = {
      week_label: openRow.week_label,
      date: toHKString(openRow.created_at).slice(0, 10),
      pending: slices.reduce((sum, r) => sum + Number(r.pending ?? 0), 0),
      stores: new Set(slices.map((r) => r.site_code)).size,
    };
  }

  return {
    first_week: first?.week_label ?? '',
    first_date: first ? toHKString(first.created_at).slice(0, 10) : '',
    last_week: last?.week_label ?? '',
    last_date: last ? toHKString(last.created_at).slice(0, 10) : '',
    batches_total: batches.length,
    batches_required: batches.filter((b) => b.reply_required !== false).length,
    batches_no_reply: batches.filter((b) => b.reply_required === false).length,
    open_batch: openBatch,
    store_count: stores.length,
    missed_total: stores.reduce((sum, s) => sum + s.missed_weeks, 0),
    missed_full_total: stores.reduce((sum, s) => sum + s.missed_full_weeks, 0),
    as_of: toHKString(new Date()),
    stores,
  };
}

/** 後台／匯出共用的篩選：關鍵字（Site／店舖／OM）＋ 最少沒回覆次數 */
export function filterZeroSalesNoReplyRows(
  rows: ZeroSalesStoreNoReplyRow[],
  filter: { q?: string; minMissed?: number } = {},
): ZeroSalesStoreNoReplyRow[] {
  const keyword = String(filter.q ?? '').trim().toUpperCase();
  const min = Number(filter.minMissed);
  const minMissed = Number.isFinite(min) && min > 0 ? Math.floor(min) : 0;
  return rows.filter((r) => {
    if (r.missed_weeks < minMissed) return false;
    if (!keyword) return true;
    return [r.site_code, r.shop, r.om]
      .some((v) => String(v ?? '').toUpperCase().includes(keyword));
  });
}

/** 刪除整個批次（items 經 FK ON DELETE CASCADE 一併清除），回傳週次及清除行數供審計。
 *  若刪除的是當時仍開放的批次，會自動重開剩下最新的批次，避免店舖完全沒有可回覆週次。 */
export async function deleteZeroSalesBatch(
  batchId: string,
): Promise<{ weekLabel: string; deletedItems: number; reopenedWeekLabel: string | null } | null> {
  return withTransaction(async (client) => {
    const existing = await client.query<{ week_label: string; closed_at: string | null }>(
      'SELECT week_label, closed_at FROM zero_sales_batches WHERE id = $1',
      [batchId],
    );
    const row = existing.rows[0];
    if (!row) return null;
    const counted = await client.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM zero_sales_items WHERE batch_id = $1',
      [batchId],
    );
    await client.query('DELETE FROM zero_sales_batches WHERE id = $1', [batchId]);
    let reopenedWeekLabel: string | null = null;
    if (!row.closed_at) {
      const reopened = await client.query<{ week_label: string }>(
        `UPDATE zero_sales_batches
            SET closed_at = NULL, closed_by = '', close_reason = ''
          WHERE NOT EXISTS (SELECT 1 FROM zero_sales_batches WHERE closed_at IS NULL)
            AND id = (SELECT id FROM zero_sales_batches
                       WHERE closed_at IS NOT NULL
                         AND COALESCE(close_reason, '') <> 'manual'
                       ORDER BY created_at DESC, id DESC LIMIT 1)
      RETURNING week_label`,
      );
      reopenedWeekLabel = reopened.rows[0]?.week_label ?? null;
    }
    return { weekLabel: row.week_label, deletedItems: Number(counted.rows[0]?.count ?? 0), reopenedWeekLabel };
  });
}

/** 手動封存某一週次（例：本週提早截止）。已封存則原樣回傳。 */
export async function closeZeroSalesBatch(
  batchId: string,
  actor: string,
): Promise<{ weekLabel: string; pending: number; alreadyClosed: boolean; replyRequired: boolean } | null> {
  return withTransaction(async (client) => {
    const cur = await client.query<{ week_label: string; closed_at: string | null; reply_required: boolean }>(
      'SELECT week_label, closed_at, reply_required FROM zero_sales_batches WHERE id = $1',
      [batchId],
    );
    const row = cur.rows[0];
    if (!row) return null;
    if (row.closed_at) {
      const counted = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM zero_sales_items WHERE batch_id = $1 AND status = 'pending'`,
        [batchId],
      );
      return {
        weekLabel: row.week_label,
        pending: Number(counted.rows[0]?.count ?? 0),
        alreadyClosed: true,
        replyRequired: row.reply_required !== false,
      };
    }
    const closed = await client.query<{ pending: string }>(
      `UPDATE zero_sales_batches
          SET closed_at = now(), closed_by = $2, close_reason = 'manual'
        WHERE id = $1 AND closed_at IS NULL
    RETURNING (SELECT count(*)::text FROM zero_sales_items i
                WHERE i.batch_id = $1 AND i.status = 'pending') AS pending`,
      [batchId, actor],
    );
    return {
      weekLabel: row.week_label,
      pending: Number(closed.rows[0]?.pending ?? 0),
      alreadyClosed: false,
      replyRequired: row.reply_required !== false,
    };
  });
}

/** 切換「本週無須回覆」：批次照樣派發（店舖可看見 Top 10），但不需要逐條回覆。
 *  * 只影響「是否需要回覆」的判斷，不會修改任何已提交的回覆
 *  * 切回需要回覆時，未回覆的行即重新變成待回覆（店舖可繼續回覆）
 *  * 可同時更新給店舖看的說明（replyNotice）
 */
export async function setZeroSalesBatchReplyRequired(input: {
  batchId: string;
  replyRequired: boolean;
  notice?: string;
  actor: string;
}): Promise<{
  weekLabel: string;
  replyRequired: boolean;
  notice: string;
  changed: boolean;
  pending: number;
  replied: number;
} | null> {
  return withTransaction(async (client) => {
    const cur = await client.query<{
      week_label: string;
      reply_required: boolean;
      reply_notice: string;
      closed_at: string | null;
    }>('SELECT week_label, reply_required, reply_notice, closed_at FROM zero_sales_batches WHERE id = $1', [
      input.batchId,
    ]);
    const row = cur.rows[0];
    if (!row) return null;
    const notice = (input.notice ?? row.reply_notice ?? '').trim().slice(0, 1000);
    const changed = row.reply_required !== input.replyRequired || (input.notice !== undefined && notice !== row.reply_notice);
    const updated = await client.query<{ reply_required: boolean; reply_notice: string }>(
      `UPDATE zero_sales_batches
          SET reply_required = $2, reply_notice = $3
        WHERE id = $1
    RETURNING reply_required, reply_notice`,
      [input.batchId, input.replyRequired, notice],
    );
    const counts = await client.query<{ pending: string; replied: string }>(
      `SELECT count(*) FILTER (WHERE status = 'pending')::text AS pending,
              count(*) FILTER (WHERE status = 'replied')::text AS replied
         FROM zero_sales_items WHERE batch_id = $1`,
      [input.batchId],
    );
    return {
      weekLabel: row.week_label,
      replyRequired: updated.rows[0]?.reply_required ?? input.replyRequired,
      notice: updated.rows[0]?.reply_notice ?? notice,
      changed,
      pending: Number(counts.rows[0]?.pending ?? 0),
      replied: Number(counts.rows[0]?.replied ?? 0),
    };
  });
}

/** 例外重開某一舊週次（讓店舖補答）；新批次上載時會再次自動封存。 */
export async function reopenZeroSalesBatch(batchId: string): Promise<{ weekLabel: string; wasOpen: boolean } | null> {
  return withTransaction(async (client) => {
    const cur = await client.query<{ week_label: string; closed_at: string | null }>(
      'SELECT week_label, closed_at FROM zero_sales_batches WHERE id = $1',
      [batchId],
    );
    const row = cur.rows[0];
    if (!row) return null;
    if (!row.closed_at) return { weekLabel: row.week_label, wasOpen: true };
    await client.query(
      `UPDATE zero_sales_batches SET closed_at = NULL, closed_by = '', close_reason = '' WHERE id = $1`,
      [batchId],
    );
    return { weekLabel: row.week_label, wasOpen: false };
  });
}

async function refreshZeroSalesBatchCounters(client: PoolClient, batchId: string): Promise<void> {
  await client.query(
    `UPDATE zero_sales_batches b
        SET row_count = (SELECT count(*) FROM zero_sales_items i WHERE i.batch_id = $1),
            store_count = (SELECT count(DISTINCT site_code) FROM zero_sales_items i WHERE i.batch_id = $1)
      WHERE b.id = $1`,
    [batchId],
  );
}

/** 刪除某批次內某店舖的全部行；批次不存在回 null，店舖無行回 { deletedItems: 0 }（由路由轉 404） */
export async function deleteZeroSalesBatchSite(batchId: string, siteCode: string): Promise<{ deletedItems: number } | null> {
  return withTransaction(async (client) => {
    const batch = await client.query('SELECT id FROM zero_sales_batches WHERE id = $1', [batchId]);
    if (!batch.rows[0]) return null;
    const del = await client.query<{ id: string }>(
      'DELETE FROM zero_sales_items WHERE batch_id = $1 AND site_code = $2 RETURNING id',
      [batchId, siteCode],
    );
    const deleted = del.rows.length;
    if (!deleted) return { deletedItems: 0 };
    await refreshZeroSalesBatchCounters(client, batchId);
    return { deletedItems: deleted };
  });
}

/** 刪除某批次內單一 SKU 行（以 item id 定位並限定 batch，避免跨批次誤刪） */
export async function deleteZeroSalesItem(batchId: string, itemId: string): Promise<{ siteCode: string; sku: string } | null> {
  return withTransaction(async (client) => {
    const del = await client.query<{ site_code: string; sku: string }>(
      'DELETE FROM zero_sales_items WHERE id = $1 AND batch_id = $2 RETURNING site_code, sku',
      [itemId, batchId],
    );
    const row = del.rows[0];
    if (!row) return null;
    await refreshZeroSalesBatchCounters(client, batchId);
    return { siteCode: row.site_code, sku: row.sku };
  });
}

export async function replyItem(input: {
  itemId: string;
  siteCode: string;
  reasonCode: string;
  reasonNote: string;
  repliedBy: string;
  repliedByUserId: string;
}): Promise<{
  /** 提交前的內容（審計用：店舖覆蓋 OM／管理員代覆時，舊值不會消失） */
  before: { status: string; reason_code: string | null; reason_note: string; replied_by: string | null };
  item: ZeroSalesItemRow;
  /** 原本由其他人提交的回覆（OM 代覆／管理員代填）；null = 首次回覆、自己改自己、或系統自動套用 */
  replacedBy: string | null;
}> {
  const reasons = await listReasons(true);
  const found = reasons.find((r) => r.code === input.reasonCode);
  if (!found) throw new ZeroSalesReplyError('回覆原因無效，請重新選擇');
  const note = (input.reasonNote ?? '').trim();
  if (found.require_note && !note) throw new ZeroSalesReplyError(`選擇「${found.label}」必須填寫補充說明`);
  if (note.length > 2000) throw new ZeroSalesReplyError('補充說明最多 2000 字');
  const current = await query<{
    id: string;
    status: string;
    reason_code: string | null;
    reason_note: string;
    replied_by: string | null;
    reply_count: number;
    reply_limit: number;
    auto_filled_at: string | null;
    closed_at: string | null;
    reply_required: boolean;
    week_label: string;
  }>(
    `SELECT i.id, i.status, i.reason_code, i.reason_note, i.replied_by,
            i.reply_count, i.reply_limit, i.auto_filled_at,
            b.closed_at, b.reply_required, b.week_label
       FROM zero_sales_items i
       JOIN zero_sales_batches b ON b.id = i.batch_id
      WHERE i.id = $1 AND i.site_code = $2`,
    [input.itemId, input.siteCode],
  );
  const cur = current.rows[0];
  if (!cur) throw new ZeroSalesReplyError('找不到此 SKU 指派');
  if (cur.reply_required === false) {
    throw new ZeroSalesReplyNotRequiredError(`「${cur.week_label}」本週無須回覆，只顯示你店舖的 Top 10 SKU 作銷售參考。`);
  }
  if (cur.closed_at) {
    throw new ZeroSalesBatchClosedError(
      `「${cur.week_label}」已截止回覆（新一週已派發），此週次只供查閱。請到最新一週回覆。`,
    );
  }
  const limit = cur.reply_limit ?? (cur.auto_filled_at ? 3 : 2);
  if ((cur.reply_count ?? 0) >= limit) {
    const edits = Math.max(1, limit - 1);
    throw new ZeroSalesReplyError(`此 SKU 已用完修改機會（可修改 ${edits} 次），如需再更改請聯絡 RP Team`);
  }
  // 原本由其他人提交的回覆（店舖自己的 replied_by = 自己的帳號）。系統自動套用的行
  // 已經在介面標示「自動套用」，不算「被別人改過」，所以不計。
  const replacedBy =
    cur.auto_filled_at === null && cur.replied_by && cur.replied_by !== input.repliedBy
      ? cur.replied_by
      : null;
  // UPDATE 同時檢查：
  //   1. 批次仍開放且需要回覆（避免「檢查後剛好被新批次封存／改為無須回覆」的競態）
  //   2. 修改次數仍未用完（reply_count < reply_limit）—— 上面的 SELECT 檢查只擋正常情況，
  //      兩個分頁同時提交時會一齊通過，只有寫進 WHERE 才真正原子。
  const r = await query<ZeroSalesItemRow>(
    `UPDATE zero_sales_items i SET status = 'replied', reason_code = $1, reason_label = $2, reason_note = $3,
      replied_at = now(), replied_by = $4, replied_by_user_id = $5, updated_at = now(),
      reply_count = reply_count + 1,
      -- 店舖一經儲存（確認或修改），此行即變成店舖回覆，不再算「系統自動套用」
      auto_filled_at = NULL
     WHERE i.id = $6 AND i.site_code = $7
       AND i.reply_count < COALESCE(i.reply_limit, CASE WHEN i.auto_filled_at IS NOT NULL THEN 3 ELSE 2 END)
       AND EXISTS (SELECT 1 FROM zero_sales_batches b
                    WHERE b.id = i.batch_id AND b.closed_at IS NULL AND b.reply_required = true)
     RETURNING i.*`,
    [found.code, found.label, note, input.repliedBy, input.repliedByUserId, input.itemId, input.siteCode],
  );
  const row = r.rows[0];
  if (!row) {
    // 競態：查一下真正原因，回傳對應錯誤碼（前端才能給正確引導）
    const st = await query<{
      closed_at: string | null;
      reply_required: boolean;
      week_label: string;
      reply_limit: number | null;
      auto_filled_at: string | null;
    }>(
      `SELECT b.closed_at, b.reply_required, b.week_label, i.reply_limit, i.auto_filled_at
         FROM zero_sales_items i JOIN zero_sales_batches b ON b.id = i.batch_id
        WHERE i.id = $1`,
      [input.itemId],
    );
    const s = st.rows[0];
    if (!s) throw new ZeroSalesReplyError('找不到此 SKU 指派');
    if (s.reply_required === false) {
      throw new ZeroSalesReplyNotRequiredError(`「${s.week_label}」本週無須回覆，只顯示你店舖的 Top 10 SKU 作銷售參考。`);
    }
    if (s.closed_at) {
      throw new ZeroSalesBatchClosedError(
        `「${cur.week_label}」已截止回覆（新一週已派發），此週次只供查閱。請到最新一週回覆。`,
      );
    }
    // 只剩一個可能：另一個請求剛好用了最後一次修改機會（唔可以誤報 BATCH_CLOSED，
    // 否則前端會把對話框關掉並跳去最新一週）
    const raceLimit = s.reply_limit ?? (s.auto_filled_at ? 3 : 2);
    throw new ZeroSalesReplyError(
      `此 SKU 已用完修改機會（可修改 ${Math.max(1, raceLimit - 1)} 次），如需再更改請聯絡 RP Team`,
    );
  }
  return {
    before: {
      status: cur.status,
      reason_code: cur.reason_code,
      reason_note: cur.reason_note ?? '',
      replied_by: cur.replied_by,
    },
    item: {
      ...row,
      payload: typeof row.payload === 'string' ? JSON.parse(row.payload as unknown as string) : (row.payload ?? {}),
      replied_at: row.replied_at ? toHKString(row.replied_at) : null,
      auto_filled_at: row.auto_filled_at ? toHKString(row.auto_filled_at as unknown as string) : null,
      auto_filled: Boolean(row.auto_filled_at),
      auto_filled_from_week: row.auto_filled_from_week ?? '',
      reply_limit: row.reply_limit ?? 2,
      is_open: true,
      batch_date: undefined,
    },
    replacedBy,
  };
}

/** 管理員代改／代填店舖回覆：不受「只可修改一次」鎖定限制，亦不佔用店舖的修改次數。
 *  已封存週次常見「店舖截單後以 email 補交」，管理員可將 pending 行直接填成 replied。
 *  `entered` = 之前未回覆、今次由管理員代填；`false` = 修改既有回覆。 */
export async function adminReplyItem(input: {
  batchId: string;
  itemId: string;
  reasonCode: string;
  reasonNote: string;
  /** 管理員帳號，寫入 replied_by 供日後追查 */
  adminUser: string;
  /** 寫入 replied_by 的前綴；預設「管理員代填」，OM 代覆時傳「OM 代覆」 */
  actorLabel?: string;
  /** true = 只可在仍開放且需要回覆的週次操作（OM 代覆用）；預設 false（管理員可改歷史） */
  requireOpen?: boolean;
}): Promise<{
  before: { reason_code: string | null; reason_label: string | null; reason_note: string };
  item: ZeroSalesItemRow;
  entered: boolean;
}> {
  const reasons = await listReasons(false);
  const found = reasons.find((r) => r.code === input.reasonCode);
  if (!found) throw new ZeroSalesReplyError('回覆原因無效，請重新選擇');
  const note = (input.reasonNote ?? '').trim();
  if (found.require_note && !note) throw new ZeroSalesReplyError(`選擇「${found.label}」必須填寫補充說明`);
  if (note.length > 2000) throw new ZeroSalesReplyError('補充說明最多 2000 字');

  if (input.requireOpen) {
    const batch = await query<{ closed_at: string | null; reply_required: boolean; week_label: string }>(
      'SELECT closed_at, reply_required, week_label FROM zero_sales_batches WHERE id = $1',
      [input.batchId],
    );
    const row = batch.rows[0];
    if (!row) throw new ZeroSalesReplyError('找不到此週次（可能已被刪除）');
    if (row.reply_required === false) {
      throw new ZeroSalesReplyNotRequiredError(`「${row.week_label}」本週無須回覆，只供參考銷售。`);
    }
    if (row.closed_at) {
      throw new ZeroSalesBatchClosedError(
        `「${row.week_label}」已截止回覆（只供查閱），OM 不可再代覆；如需更正請聯絡 RP Team。`,
      );
    }
  }
  const openGuard = input.requireOpen
    ? `AND EXISTS (SELECT 1 FROM zero_sales_batches ob
                    WHERE ob.id = i.batch_id AND ob.closed_at IS NULL AND ob.reply_required = true)`
    : '';
  const actorLabel = input.actorLabel ?? '管理員代填';

  const current = await query<{
    status: string;
    reply_count: number;
    reason_code: string | null;
    reason_label: string | null;
    reason_note: string;
  }>(
    'SELECT status, reply_count, reason_code, reason_label, reason_note FROM zero_sales_items WHERE id = $1 AND batch_id = $2',
    [input.itemId, input.batchId],
  );
  const cur = current.rows[0];
  if (!cur) throw new ZeroSalesReplyError('找不到此 SKU 行（可能已被刪除）');
  const before = { reason_code: cur.reason_code, reason_label: cur.reason_label, reason_note: cur.reason_note };

  if (cur.status === 'pending') {
    // 代填：狀態轉 replied、記錄回覆人為代覆者、給予 1 次（店舖仍可在開放週次修改一次）
    const inserted = await query<ZeroSalesItemRow>(
      `UPDATE zero_sales_items i
          SET status = 'replied', reason_code = $1, reason_label = $2, reason_note = $3,
              replied_at = now(), replied_by = $4, replied_by_user_id = NULL,
              updated_at = now(), reply_count = GREATEST(reply_count, 1),
              auto_filled_at = NULL
        WHERE i.id = $5 AND i.batch_id = $6 AND i.status = 'pending' ${openGuard}
        RETURNING i.*`,
      [found.code, found.label, note, `${actorLabel}（${input.adminUser}）`, input.itemId, input.batchId],
    );
    const row = inserted.rows[0];
    if (!row) {
      if (input.requireOpen) {
        const b = await query<{ closed_at: string | null; reply_required: boolean; week_label: string }>(
          'SELECT closed_at, reply_required, week_label FROM zero_sales_batches WHERE id = $1',
          [input.batchId],
        );
        const brow = b.rows[0];
        if (brow?.reply_required === false) {
          throw new ZeroSalesReplyNotRequiredError(`「${brow.week_label}」本週無須回覆，只供參考銷售。`);
        }
        if (brow?.closed_at) {
          throw new ZeroSalesBatchClosedError(
            `「${brow.week_label}」已截止回覆（只供查閱），OM 不可再代覆；如需更正請聯絡 RP Team。`,
          );
        }
      }
      throw new ZeroSalesReplyError('此 SKU 狀態已改變，請重新載入後再試');
    }
    return {
      before,
      item: {
        ...row,
        payload: typeof row.payload === 'string' ? JSON.parse(row.payload as unknown as string) : (row.payload ?? {}),
        replied_at: row.replied_at ? toHKString(row.replied_at) : null,
        auto_filled_at: row.auto_filled_at ? toHKString(row.auto_filled_at as unknown as string) : null,
        auto_filled: Boolean(row.auto_filled_at),
        auto_filled_from_week: row.auto_filled_from_week ?? '',
        reply_limit: row.reply_limit ?? 2,
        batch_date: undefined,
      },
      entered: true,
    };
  }

  if (!cur.reason_code) throw new ZeroSalesReplyError('此 SKU 沒有可編輯的回覆原因');
  const r = await query<ZeroSalesItemRow>(
    `UPDATE zero_sales_items i
        SET reason_code = $1, reason_label = $2, reason_note = $3, updated_at = now(),
            replied_by = CASE WHEN i.auto_filled_at IS NOT NULL THEN $6 ELSE i.replied_by END,
            auto_filled_at = NULL
      WHERE i.id = $4 AND i.batch_id = $5 ${openGuard}
      RETURNING i.*`,
    [found.code, found.label, note, input.itemId, input.batchId, `${actorLabel}（${input.adminUser}）`],
  );
  const row = r.rows[0];
  if (!row) {
    if (input.requireOpen) {
      const b = await query<{ closed_at: string | null; reply_required: boolean; week_label: string }>(
        'SELECT closed_at, reply_required, week_label FROM zero_sales_batches WHERE id = $1',
        [input.batchId],
      );
      const brow = b.rows[0];
      if (brow?.reply_required === false) {
        throw new ZeroSalesReplyNotRequiredError(`「${brow.week_label}」本週無須回覆，只供參考銷售。`);
      }
      if (brow?.closed_at) {
        throw new ZeroSalesBatchClosedError(
          `「${brow.week_label}」已截止回覆（只供查閱），OM 不可再代覆；如需更正請聯絡 RP Team。`,
        );
      }
    }
    throw new ZeroSalesReplyError('找不到此 SKU 行（可能已被刪除）');
  }
  return {
    before,
    item: {
      ...row,
      payload: typeof row.payload === 'string' ? JSON.parse(row.payload as unknown as string) : (row.payload ?? {}),
      replied_at: row.replied_at ? toHKString(row.replied_at) : null,
      auto_filled_at: row.auto_filled_at ? toHKString(row.auto_filled_at as unknown as string) : null,
      auto_filled: Boolean(row.auto_filled_at),
      auto_filled_from_week: row.auto_filled_from_week ?? '',
      reply_limit: row.reply_limit ?? 2,
      batch_date: undefined,
    },
    entered: false,
  };
}

export interface ZeroSalesBuyerFollowupRow extends ZeroSalesRepeatSkuRow {
  /** 重複店舖行的 Shop Stock Qty (CM) 總計（空白／非數字不計） */
  stock_total: number;
  /** 重複店舖行中已回覆原因 Top 2，格式「原因 (n)」以「；」分隔 */
  top_reasons: string;
  /** 有重複上榜的店舖清單（Site Code，字母排序，逗號分隔） */
  store_list: string;
}

export interface ZeroSalesBuyerFollowupFilter extends ZeroSalesRepeatSkuFilter {}

/** Buyer 跟進一頁：跨店重複 SKU 排行 + 庫存總計 + Top 原因 + 重複店舖清單。
 *  以 listZeroSalesRepeatSkus 取排名，再一次過查該批 SKU 的全部行在 JS 彙總
 *  （避免 SQL 解析「1,200」千分位庫存字串的方言差異，PGlite／PG 共用同一邏輯）。 */
export async function listZeroSalesBuyerFollowup(
  filter: ZeroSalesBuyerFollowupFilter = {},
): Promise<ZeroSalesBuyerFollowupRow[]> {
  const base = await listZeroSalesRepeatSkus(filter);
  if (!base.length) return [];
  const minCount = Math.min(20, Math.max(2, Math.floor(filter.minCount ?? 2) || 2));
  const skus = base.map((r) => r.sku);
  const whereParts = ['i.sku = ANY($1::text[])'];
  const params: unknown[] = [skus];
  if (filter.siteCode) {
    params.push(filter.siteCode);
    whereParts.push(`i.site_code = $${params.length}`);
  }
  if (filter.buyer) {
    params.push(`%${filter.buyer}%`);
    whereParts.push(`COALESCE(i.payload->>'Buyer', '') ILIKE $${params.length}`);
  }
  const r = await query<{
    sku: string;
    site_code: string;
    stock_text: string | null;
    reason_label: string | null;
    status: string;
  }>(
    `SELECT i.sku, i.site_code,
            i.payload->>'Shop Stock Qty (CM)' AS stock_text,
            COALESCE(i.reason_label, '') AS reason_label,
            i.status
       FROM zero_sales_items i
      WHERE ${whereParts.join(' AND ')}`,
    params,
  );
  const parseStock = (t: string | null | undefined): number | null => {
    const s = (t ?? '').replace(/,/g, '').trim();
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  };
  const bySku = new Map<string, Array<{ site_code: string; stock: number | null; reason: string; status: string }>>();
  for (const row of r.rows) {
    const list = bySku.get(row.sku) ?? [];
    list.push({ site_code: row.site_code, stock: parseStock(row.stock_text), reason: row.reason_label || '', status: row.status });
    bySku.set(row.sku, list);
  }
  return base.map((b) => {
    const rows = bySku.get(b.sku) ?? [];
    // 同店出現次數 ≥ minCount 的才算重複店舖（與排名定義一致）
    const occ = new Map<string, number>();
    for (const x of rows) occ.set(x.site_code, (occ.get(x.site_code) ?? 0) + 1);
    const repeatSites = [...occ.entries()].filter(([, n]) => n >= minCount).map(([s]) => s).sort((x, y) => x.localeCompare(y));
    const repeatSet = new Set(repeatSites);
    const repeatRows = rows.filter((x) => repeatSet.has(x.site_code));
    let stockTotal = 0;
    let hasStock = false;
    for (const x of repeatRows) {
      if (x.stock !== null) { stockTotal += x.stock; hasStock = true; }
    }
    const reasonCounts = new Map<string, number>();
    for (const x of repeatRows) {
      if (x.status === 'replied') {
        const label = x.reason || '（未分類）';
        reasonCounts.set(label, (reasonCounts.get(label) ?? 0) + 1);
      }
    }
    const topReasons = [...reasonCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([label, n]) => `${label} (${n})`)
      .join('；');
    return {
      ...b,
      stock_total: hasStock ? stockTotal : 0,
      top_reasons: topReasons,
      store_list: repeatSites.join(', '),
    };
  });
}

/* ==================== S27 管理層：全歷史店舖回覆原因集中統計 ==================== */

export type ZeroSalesReplyHistoryRange = 'all' | '12w' | '8w' | '4w';
export type ZeroSalesReplyHistorySource = 'all' | 'manual';
export type ZeroSalesReplyHistorySort = 'count' | 'stores' | 'weeks' | 'notes';
export type ZeroSalesReplyOrigin = 'manual' | 'auto' | 'admin';

export interface ZeroSalesReplyHistoryFilter {
  range?: ZeroSalesReplyHistoryRange;
  source?: ZeroSalesReplyHistorySource;
  buyer?: string;
  reason?: string;
  skuStatus?: string;
  priceBand?: string;
  q?: string;
  sort?: ZeroSalesReplyHistorySort;
  limit?: number;
}

export interface ZeroSalesReasonStatItem {
  code: string;
  label: string;
  count: number;
  pct: number;
}

/**
 * 最新一期 S27 報表為每款 SKU 提供的全公司貨況。
 *
 * 口徑：呢個係「最新一期 S27 報表日」嘅每週快照，唔係即時庫存，
 * 亦唔係店舖回覆當時嘅庫存（逐間舖嘅當時庫存仍以 payload 的 Shop Stock Qty (CM) 為準）。
 * S27 冇該 SKU、或欄位空白 → null，前端顯示「—」，絕不補 0。
 */
export type ZeroSalesS27Flag = 'stock_and_po' | 'stock_only' | 'out_of_stock';

export interface ZeroSalesS27Snapshot {
  /** S27 報表日（YYYY-MM-DD） */
  report_date: string;
  /** 全線存貨件數（店舖＋倉庫），對應 S27「全線存貨件數」 */
  stock_qty: number | null;
  /** 在途採購單件數（On Order PO Qty） */
  po_qty: number | null;
  /** 倉庫鎖定件數（Blocked＋QI） */
  blocked_qty: number | null;
  /** 全線周轉日數 */
  turndays: number | null;
  /** S27 最新 SKU Status（例如 Active / Discontinue） */
  status: string;
  /** S27 零售價 */
  price: number | null;
  /** S27 價格帶（例如 $100–$199） */
  price_band: string;
  flag: ZeroSalesS27Flag | null;
  flag_label: string;
}

/** 本次對接的覆蓋率：對得上／檢查了幾款 SKU，避免「靜靜當 0」 */
export interface ZeroSalesS27Meta {
  report_date: string;
  matched: number;
  requested: number;
}

export interface ZeroSalesReplyHistorySkuRow {
  sku: string;
  brand: string;
  desc: string;
  buyer: string;
  mch1: string;
  /** SKU Status：優先取最新 S27 Status，若對不上則退回零銷售原表 Item Status */
  sku_status: string;
  sku_status_source: 's27' | 'zero_sales' | '';
  /** 供應來源（來自零銷售原表 Supply Source，例如 Warehouse / Vendor） */
  supply_source: string;
  /** 價格帶（來自最新 S27） */
  price_band: string;
  /** 零售價（來自最新 S27，無資料時為 null） */
  retail_price: number | null;
  /** 最新一期 S27 貨況；S27 未上載或對不上該 SKU 時為 null */
  s27: ZeroSalesS27Snapshot | null;
  reply_count: number;
  store_count: number;
  week_count: number;
  note_count: number;
  auto_count: number;
  top_reason_code: string;
  top_reason_label: string;
  top_reason_count: number;
  top_reason_pct: number;
  consensus_flag: boolean;
  reasons: ZeroSalesReasonStatItem[];
  sample_note: string;
  latest_week: string;
}

export interface ZeroSalesReplyHistoryByReasonRow {
  code: string;
  label: string;
  count: number;
  pct: number;
  sku_count: number;
  store_count: number;
  top_skus: Array<{ sku: string; brand: string; desc: string; count: number; store_count: number }>;
  recent_notes: Array<{ site_code: string; shop_name: string; week_label: string; sku: string; note: string }>;
}

export interface ZeroSalesReplyHistoryByStoreRow {
  site_code: string;
  shop_name: string;
  om: string;
  reply_count: number;
  sku_count: number;
  top_reason_code: string;
  top_reason_label: string;
  top_reason_count: number;
  top_reason_pct: number;
  reasons: ZeroSalesReasonStatItem[];
  note_count: number;
  auto_count: number;
}

export interface ZeroSalesReplyHistoryByBuyerRow {
  buyer: string;
  reply_count: number;
  sku_count: number;
  frequent_sku_count: number;
  store_count: number;
  top_reason_code: string;
  top_reason_label: string;
  top_reason_count: number;
  top_reason_pct: number;
  reasons: ZeroSalesReasonStatItem[];
  top_skus: Array<{ sku: string; brand: string; count: number }>;
  note_count: number;
  auto_count: number;
}

export interface ZeroSalesReplyHistoryByStatusRow {
  sku_status: string;
  reply_count: number;
  sku_count: number;
  frequent_sku_count: number;
  store_count: number;
  top_reason_code: string;
  top_reason_label: string;
  top_reason_count: number;
  top_reason_pct: number;
  reasons: ZeroSalesReasonStatItem[];
  top_skus: Array<{ sku: string; brand: string; count: number }>;
  note_count: number;
  auto_count: number;
}

export interface ZeroSalesReplyHistoryReport {
  meta: {
    from_week: string;
    to_week: string;
    week_count: number;
    total_batches: number;
    total_replies: number;
    range: ZeroSalesReplyHistoryRange;
    source: ZeroSalesReplyHistorySource;
  };
  kpi: {
    total_replies: number;
    auto_filled_count: number;
    manual_count: number;
    unique_skus: number;
    frequent_skus: number;
    top_reason_code: string;
    top_reason_label: string;
    top_reason_count: number;
    top_reason_pct: number;
    note_count: number;
    note_pct: number;
  };
  reason_options: Array<{ code: string; label: string }>;
  buyer_options: string[];
  sku_status_options: string[];
  price_band_options: string[];
  reason_distribution: ZeroSalesReasonStatItem[];
  skus: ZeroSalesReplyHistorySkuRow[];
  total_sku_count: number;
  /** 最新一期 S27 對接情況；從未上載 S27 或該期冇明細時為 null */
  s27_meta: ZeroSalesS27Meta | null;
  by_reason: ZeroSalesReplyHistoryByReasonRow[];
  by_buyer: ZeroSalesReplyHistoryByBuyerRow[];
  by_status: ZeroSalesReplyHistoryByStatusRow[];
  by_store: ZeroSalesReplyHistoryByStoreRow[];
}

export interface ZeroSalesSkuReplyDetailItem {
  week_label: string;
  batch_date: string;
  site_code: string;
  shop_name: string;
  om: string;
  stock_qty: string;
  reason_code: string;
  reason_label: string;
  reason_note: string;
  source: ZeroSalesReplyOrigin;
  replied_at: string;
  auto_filled_from_week: string;
}

export interface ZeroSalesSkuReplyDetail {
  sku: string;
  brand: string;
  desc: string;
  buyer: string;
  mch1: string;
  sku_status: string;
  sku_status_source: 's27' | 'zero_sales' | '';
  supply_source: string;
  price_band: string;
  retail_price: number | null;
  /** 最新一期 S27 貨況（全公司層級，同所有店舖行共用同一組數字） */
  s27: ZeroSalesS27Snapshot | null;
  s27_meta: ZeroSalesS27Meta | null;
  total_count: number;
  store_count: number;
  week_count: number;
  items: ZeroSalesSkuReplyDetailItem[];
}

interface RawReplyHistoryRow {
  batch_id: string;
  week_label: string;
  batch_created_at: Date | string;
  site_code: string;
  sku: string;
  brand: string;
  desc: string;
  buyer: string;
  mch1: string;
  item_status: string;
  supply_source: string;
  stock_qty: string;
  payload_shop: string;
  payload_om: string;
  reason_code: string;
  reason_label: string;
  reason_note: string;
  source: ZeroSalesReplyOrigin;
  replied_at: string;
  auto_filled_from_week: string;
}

function classifyReplySource(
  autoFilledAt: unknown,
  repliedByUserId: unknown,
  repliedBy: string | null | undefined,
): ZeroSalesReplyOrigin {
  if (autoFilledAt) return 'auto';
  const rb = (repliedBy ?? '').trim();
  if (!repliedByUserId && (rb.startsWith('管理員') || rb.startsWith('OM'))) return 'admin';
  return 'manual';
}

function sanitizeExcelFormulaCell(v: string): string {
  if (!v) return '';
  return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}

async function loadRawReplyHistory(filter: {
  range?: ZeroSalesReplyHistoryRange;
  sku?: string;
}): Promise<{
  totalBatches: number;
  selectedBatchIds: string[];
  rows: RawReplyHistoryRow[];
  reasonOrder: Array<{ code: string; label: string }>;
  storeNameBySite: Map<string, string>;
  omBySite: Map<string, string>;
}> {
  const range: ZeroSalesReplyHistoryRange = filter.range ?? 'all';
  const [batchesRes, reasonsList, storesRes, omInfoMap] = await Promise.all([
    query<{ id: string; week_label: string; created_at: Date | string }>(
      `SELECT id, week_label, created_at
         FROM zero_sales_batches
        ORDER BY created_at DESC`,
    ),
    listReasons(false),
    query<{ site_code: string; shop: string }>(
      `SELECT site_code, shop FROM stores`,
    ),
    getEffectiveOmBySite(),
  ]);

  const omBySite = new Map<string, string>();
  for (const [k, info] of omInfoMap.entries()) {
    if (info.om) omBySite.set(k.toUpperCase(), info.om);
  }

  const allBatches = batchesRes.rows;
  const maxBatches = range === '4w' ? 4 : range === '8w' ? 8 : range === '12w' ? 12 : allBatches.length;
  const selectedBatches = allBatches.slice(0, maxBatches);
  const selectedBatchIds = selectedBatches.map((b) => b.id);

  const storeNameBySite = new Map<string, string>();
  for (const s of storesRes.rows) {
    storeNameBySite.set(s.site_code.toUpperCase(), s.shop);
  }

  const reasonOrder = reasonsList.map((r) => ({ code: r.code, label: r.label }));
  const reasonLabelByCode = new Map<string, string>(reasonOrder.map((r) => [r.code, r.label]));

  if (!selectedBatchIds.length) {
    return { totalBatches: 0, selectedBatchIds: [], rows: [], reasonOrder, storeNameBySite, omBySite };
  }

  const params: unknown[] = [selectedBatchIds];
  let skuClause = '';
  if (filter.sku) {
    params.push(filter.sku);
    skuClause = `AND i.sku = $${params.length}`;
  }

  const r = await query<{
    batch_id: string;
    week_label: string;
    batch_created_at: Date | string;
    site_code: string;
    sku: string;
    brand: string | null;
    sku_desc: string | null;
    buyer: string | null;
    mch1: string | null;
    item_status: string | null;
    supply_source: string | null;
    stock_qty: string | null;
    payload_shop: string | null;
    payload_om: string | null;
    reason_code: string | null;
    reason_label: string | null;
    reason_note: string | null;
    auto_filled_at: Date | string | null;
    auto_filled_from_week: string | null;
    replied_by: string | null;
    replied_by_user_id: string | null;
    replied_at: Date | string | null;
  }>(
    `SELECT i.batch_id,
            b.week_label,
            b.created_at AS batch_created_at,
            i.site_code,
            i.sku,
            COALESCE(i.payload->>'Brand', '') AS brand,
            COALESCE(i.payload->>'SKU Desc', '') AS sku_desc,
            COALESCE(i.payload->>'Buyer', '') AS buyer,
            COALESCE(i.payload->>'Adj. MCH1', '') AS mch1,
            COALESCE(i.payload->>'Item Status', '') AS item_status,
            COALESCE(i.payload->>'Supply Source', '') AS supply_source,
            COALESCE(i.payload->>'Shop Stock Qty (CM)', '') AS stock_qty,
            COALESCE(i.payload->>'Shop Name', '') AS payload_shop,
            COALESCE(i.payload->>'OM', '') AS payload_om,
            COALESCE(i.reason_code, '') AS reason_code,
            COALESCE(i.reason_label, '') AS reason_label,
            COALESCE(i.reason_note, '') AS reason_note,
            i.auto_filled_at,
            COALESCE(i.auto_filled_from_week, '') AS auto_filled_from_week,
            i.replied_by,
            i.replied_by_user_id,
            i.replied_at
       FROM zero_sales_items i
       JOIN zero_sales_batches b ON b.id = i.batch_id
      WHERE i.status = 'replied'
        AND i.batch_id = ANY($1::uuid[])
        ${skuClause}
      ORDER BY b.created_at DESC, i.replied_at DESC NULLS LAST, i.site_code ASC, i.sku ASC`,
    params,
  );

  const rows: RawReplyHistoryRow[] = r.rows.map((row) => {
    const code = (row.reason_code || '').trim() || 'uncategorized';
    const label = (row.reason_label || '').trim() || reasonLabelByCode.get(code) || '（未分類）';
    return {
      batch_id: row.batch_id,
      week_label: row.week_label,
      batch_created_at: row.batch_created_at,
      site_code: row.site_code,
      sku: row.sku,
      brand: (row.brand || '').trim(),
      desc: (row.sku_desc || '').trim(),
      buyer: (row.buyer || '').trim(),
      mch1: (row.mch1 || '').trim(),
      item_status: (row.item_status || '').trim(),
      supply_source: (row.supply_source || '').trim(),
      stock_qty: (row.stock_qty || '').trim(),
      payload_shop: (row.payload_shop || '').trim(),
      payload_om: (row.payload_om || '').trim(),
      reason_code: code,
      reason_label: label,
      reason_note: (row.reason_note || '').trim(),
      source: classifyReplySource(row.auto_filled_at, row.replied_by_user_id, row.replied_by),
      replied_at: row.replied_at ? toHKString(row.replied_at) : '',
      auto_filled_from_week: (row.auto_filled_from_week || '').trim(),
    };
  });

  return {
    totalBatches: allBatches.length,
    selectedBatchIds,
    rows,
    reasonOrder,
    storeNameBySite,
    omBySite,
  };
}

function resolveRowSkuStatus(
  row: RawReplyHistoryRow,
  s27BySku: Map<string, ZeroSalesS27Snapshot>,
): { status: string; source: 's27' | 'zero_sales' | '' } {
  const s27Status = (s27BySku.get(normalizeSkuKey(row.sku))?.status ?? '').trim();
  if (s27Status) return { status: s27Status, source: 's27' };
  const zsStatus = (row.item_status ?? '').trim();
  if (zsStatus) return { status: zsStatus, source: 'zero_sales' };
  return { status: '', source: '' };
}

function resolveRowPriceBand(
  row: RawReplyHistoryRow,
  s27BySku: Map<string, ZeroSalesS27Snapshot>,
): string {
  return (s27BySku.get(normalizeSkuKey(row.sku))?.price_band ?? '').trim();
}

function priceBandSortKey(band: string): [number, string] {
  const trimmed = band.trim();
  const numMatch = trimmed.match(/(\d+(?:\.\d+)?)/);
  if (!numMatch) return [Number.MAX_SAFE_INTEGER, trimmed];
  const n = Number(numMatch[1]);
  // 例如 "<$50" 應排喺 "$50–$99" 之前
  const isLess = /^[<＜≤]/.test(trimmed);
  return [isLess ? n - 0.5 : n, trimmed];
}

function comparePriceBands(a: string, b: string): number {
  const [na, sa] = priceBandSortKey(a);
  const [nb, sb] = priceBandSortKey(b);
  if (na !== nb) return na - nb;
  return sa.localeCompare(sb, 'zh-Hant', { numeric: true });
}

function applyHistoryFilters(
  rows: RawReplyHistoryRow[],
  filter: {
    source?: ZeroSalesReplyHistorySource;
    buyer?: string;
    reason?: string;
    skuStatus?: string;
    priceBand?: string;
    q?: string;
  },
  storeNameBySite: Map<string, string>,
  omBySite: Map<string, string>,
  s27BySku: Map<string, ZeroSalesS27Snapshot>,
): RawReplyHistoryRow[] {
  const source: ZeroSalesReplyHistorySource = filter.source === 'manual' ? 'manual' : 'all';
  const buyer = (filter.buyer ?? '').trim();
  const reason = (filter.reason ?? '').trim();
  const skuStatus = (filter.skuStatus ?? '').trim();
  const priceBand = (filter.priceBand ?? '').trim();
  const q = (filter.q ?? '').trim().toLowerCase();

  return rows.filter((row) => {
    if (source === 'manual' && row.source === 'auto') return false;
    if (buyer && row.buyer !== buyer) return false;
    if (reason && row.reason_code !== reason) return false;
    const resolvedStatus = resolveRowSkuStatus(row, s27BySku).status;
    const resolvedBand = resolveRowPriceBand(row, s27BySku);
    if (skuStatus && resolvedStatus !== skuStatus) return false;
    if (priceBand && resolvedBand !== priceBand) return false;
    if (q) {
      const shopName = storeNameBySite.get(row.site_code.toUpperCase()) || row.payload_shop;
      const om = omBySite.get(row.site_code.toUpperCase()) || row.payload_om;
      const hay = `${row.sku} ${row.brand} ${row.desc} ${row.site_code} ${shopName} ${om} ${row.reason_note} ${row.buyer} ${row.mch1} ${resolvedStatus} ${resolvedBand} ${row.supply_source}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

const S27_FLAG_LABELS: Record<ZeroSalesS27Flag, string> = {
  stock_and_po: '有貨仍在途',
  stock_only: '有貨無在途',
  out_of_stock: '全線缺貨',
};

/** 兩邊 SKU 都出自同一上游主檔，只需統一走去空白與大小寫差異 */
function normalizeSkuKey(sku: string | null | undefined): string {
  return (sku ?? '').trim().toUpperCase();
}

function classifyS27Flag(stockQty: number | null, poQty: number | null): ZeroSalesS27Flag | null {
  if (stockQty === null) return null;
  if (stockQty <= 0) return 'out_of_stock';
  return poQty !== null && poQty > 0 ? 'stock_and_po' : 'stock_only';
}

/**
 * 讀取「最新一期」S27（按 report_date，與 S27 其他查詢一致）內指定 SKU 的存貨與在途數字。
 *
 * 資料紀律：
 *   * 從未上載 S27、或最新一期已清走明細（has_details=false）→ 全部 null，前端顯示「—」；
 *   * 對唔上該 SKU → null，絕不補 0（0 代表「全公司真係冇貨／冇在途」，同「冇資料」必須分得開）；
 *   * extra_json 的存貨件數以文字取出、在 JS 解析，避免個別非數字值令整條查詢失敗；
 *   * 同一批次如有重複 SKU，取存貨成本最大嗰條，避免重複計。
 */
async function loadLatestS27Snapshot(skus: string[]): Promise<{
  meta: ZeroSalesS27Meta | null;
  bySku: Map<string, ZeroSalesS27Snapshot>;
}> {
  const keys = [...new Set(skus.map(normalizeSkuKey).filter(Boolean))];
  if (!keys.length) return { meta: null, bySku: new Map() };

  const batchRes = await query<{ id: string; report_date: string; has_details: boolean }>(
    `SELECT id, report_date::text AS report_date, has_details
       FROM s27_batches
      ORDER BY report_date DESC
      LIMIT 1`,
  );
  const batch = batchRes.rows[0];
  if (!batch || !batch.has_details) return { meta: null, bySku: new Map() };

  const r = await query<{
    sku_key: string;
    stock_qty_text: string | null;
    po_qty: number | string | null;
    blocked_qty: number | string | null;
    turndays: number | string | null;
    sku_status_text: string | null;
    price_text: string | null;
    price_band_text: string | null;
  }>(
    `SELECT DISTINCT ON (upper(btrim(sku)))
            upper(btrim(sku)) AS sku_key,
            NULLIF(btrim(extra_json->>'stockQty'), '') AS stock_qty_text,
            po_qty, blocked_qty, turndays,
            NULLIF(btrim(extra_json->>'status'), '') AS sku_status_text,
            NULLIF(btrim(extra_json->>'price'), '') AS price_text,
            NULLIF(btrim(extra_json->>'band'), '') AS price_band_text
       FROM s27_sku_details
      WHERE batch_id = $1
        AND upper(btrim(sku)) = ANY($2::text[])
      ORDER BY upper(btrim(sku)), stock_cost DESC NULLS LAST`,
    [batch.id, keys],
  );

  const bySku = new Map<string, ZeroSalesS27Snapshot>();
  for (const row of r.rows) {
    const stockQty = numOrNull(row.stock_qty_text);
    const poQty = numOrNull(row.po_qty);
    const flag = classifyS27Flag(stockQty, poQty);
    bySku.set(row.sku_key, {
      report_date: batch.report_date,
      stock_qty: stockQty,
      po_qty: poQty,
      blocked_qty: numOrNull(row.blocked_qty),
      turndays: numOrNull(row.turndays),
      status: (row.sku_status_text ?? '').trim(),
      price: numOrNull(row.price_text),
      price_band: (row.price_band_text ?? '').trim(),
      flag,
      flag_label: flag ? S27_FLAG_LABELS[flag] : '',
    });
  }

  return {
    meta: { report_date: batch.report_date, matched: bySku.size, requested: keys.length },
    bySku,
  };
}

export async function getZeroSalesReplyHistory(
  filter: ZeroSalesReplyHistoryFilter = {},
): Promise<ZeroSalesReplyHistoryReport> {
  const range: ZeroSalesReplyHistoryRange =
    filter.range === '4w' || filter.range === '8w' || filter.range === '12w' ? filter.range : 'all';
  const rawLoaded = await loadRawReplyHistory({ range });

  // 一次過查出目前時間範圍內所有出現過 SKU 嘅最新 S27 快照，供 SKU Status / 價格帶下拉選單、篩選與分類分頁使用
  const allRawSkus = [...new Set(rawLoaded.rows.map((row) => row.sku))];
  const s27Snap = await loadLatestS27Snapshot(allRawSkus);

  return computeZeroSalesReplyHistory(filter, rawLoaded, s27Snap).report;
}

function computeZeroSalesReplyHistory(
  filter: ZeroSalesReplyHistoryFilter,
  rawLoaded: Awaited<ReturnType<typeof loadRawReplyHistory>>,
  s27Snap: Awaited<ReturnType<typeof loadLatestS27Snapshot>>,
): { report: ZeroSalesReplyHistoryReport; filtered: RawReplyHistoryRow[] } {
  const range: ZeroSalesReplyHistoryRange =
    filter.range === '4w' || filter.range === '8w' || filter.range === '12w' ? filter.range : 'all';
  const source: ZeroSalesReplyHistorySource = filter.source === 'manual' ? 'manual' : 'all';
  const sort: ZeroSalesReplyHistorySort =
    filter.sort === 'stores' || filter.sort === 'weeks' || filter.sort === 'notes' ? filter.sort : 'count';
  const limit =
    filter.limit === Infinity
      ? Infinity
      : Math.min(500, Math.max(10, Math.floor(filter.limit ?? 200) || 200));

  const { totalBatches, rows: rawRows, reasonOrder, storeNameBySite, omBySite } = rawLoaded;

  // 下拉選單以目前時間範圍內的資料為準（不受已選 buyer / reason / status / priceBand 收窄）
  const buyerSet = new Set<string>();
  const skuStatusSet = new Set<string>();
  const priceBandSet = new Set<string>();
  const seenReasons = new Map<string, string>();
  for (const r of reasonOrder) seenReasons.set(r.code, r.label);
  for (const row of rawRows) {
    if (row.buyer) buyerSet.add(row.buyer);
    if (!seenReasons.has(row.reason_code)) seenReasons.set(row.reason_code, row.reason_label);
    const st = resolveRowSkuStatus(row, s27Snap.bySku).status;
    if (st) skuStatusSet.add(st);
    const band = resolveRowPriceBand(row, s27Snap.bySku);
    if (band) priceBandSet.add(band);
  }
  const buyerOptions = [...buyerSet].sort((a, b) => a.localeCompare(b));
  const skuStatusOptions = [...skuStatusSet].sort((a, b) => a.localeCompare(b, 'zh-Hant', { numeric: true }));
  const priceBandOptions = [...priceBandSet].sort(comparePriceBands);
  const reasonOptions = [...seenReasons.entries()].map(([code, label]) => ({ code, label }));

  const filtered = applyHistoryFilters(
    rawRows,
    {
      source,
      buyer: filter.buyer,
      reason: filter.reason,
      skuStatus: filter.skuStatus,
      priceBand: filter.priceBand,
      q: filter.q,
    },
    storeNameBySite,
    omBySite,
    s27Snap.bySku,
  );
  const totalReplies = filtered.length;

  // 時間範圍（filtered 已按 batch_created_at DESC 排好）
  const weekSet = new Set<string>();
  for (const row of filtered) weekSet.add(row.week_label);
  const toWeek = filtered[0]?.week_label ?? '';
  const fromWeek = filtered[filtered.length - 1]?.week_label ?? '';

  let autoCount = 0;
  let noteCount = 0;
  const reasonTotals = new Map<string, { code: string; label: string; count: number }>();
  for (const r of reasonOptions) reasonTotals.set(r.code, { code: r.code, label: r.label, count: 0 });

  interface SkuAcc {
    sku: string;
    brand: string;
    desc: string;
    buyer: string;
    mch1: string;
    sku_status: string;
    sku_status_source: 's27' | 'zero_sales' | '';
    supply_source: string;
    price_band: string;
    retail_price: number | null;
    reply_count: number;
    stores: Set<string>;
    weeks: Set<string>;
    note_count: number;
    auto_count: number;
    reasons: Map<string, { code: string; label: string; count: number }>;
    sample_note: string;
    latest_week: string;
  }
  const skuMap = new Map<string, SkuAcc>();

  interface ReasonAcc {
    code: string;
    label: string;
    count: number;
    skus: Map<string, { sku: string; brand: string; desc: string; count: number; stores: Set<string> }>;
    stores: Set<string>;
    recent_notes: Array<{ site_code: string; shop_name: string; week_label: string; sku: string; note: string }>;
  }
  const byReasonMap = new Map<string, ReasonAcc>();
  for (const r of reasonOptions) {
    byReasonMap.set(r.code, { code: r.code, label: r.label, count: 0, skus: new Map(), stores: new Set(), recent_notes: [] });
  }

  interface StoreAcc {
    site_code: string;
    shop_name: string;
    om: string;
    reply_count: number;
    skus: Set<string>;
    reasons: Map<string, { code: string; label: string; count: number }>;
    note_count: number;
    auto_count: number;
  }
  const storeMap = new Map<string, StoreAcc>();

  interface BuyerAcc {
    buyer: string;
    reply_count: number;
    skus: Map<string, { sku: string; brand: string; count: number }>;
    stores: Set<string>;
    reasons: Map<string, { code: string; label: string; count: number }>;
    note_count: number;
    auto_count: number;
  }
  const buyerMap = new Map<string, BuyerAcc>();

  interface StatusAcc {
    sku_status: string;
    reply_count: number;
    skus: Map<string, { sku: string; brand: string; count: number }>;
    stores: Set<string>;
    reasons: Map<string, { code: string; label: string; count: number }>;
    note_count: number;
    auto_count: number;
  }
  const statusMap = new Map<string, StatusAcc>();

  for (const row of filtered) {
    if (row.source === 'auto') autoCount++;
    if (row.reason_note) noteCount++;

    const shopName = storeNameBySite.get(row.site_code.toUpperCase()) || row.payload_shop || row.site_code;
    const om = omBySite.get(row.site_code.toUpperCase()) || row.payload_om || '—';

    // 總原因計數
    const rt = reasonTotals.get(row.reason_code) ?? { code: row.reason_code, label: row.reason_label, count: 0 };
    rt.count++;
    reasonTotals.set(row.reason_code, rt);

    // 按 SKU
    const s27Row = s27Snap.bySku.get(normalizeSkuKey(row.sku)) ?? null;
    const resolvedStatus = resolveRowSkuStatus(row, s27Snap.bySku);
    let skuAcc = skuMap.get(row.sku);
    if (!skuAcc) {
      skuAcc = {
        sku: row.sku,
        brand: row.brand,
        desc: row.desc,
        buyer: row.buyer,
        mch1: row.mch1,
        sku_status: resolvedStatus.status,
        sku_status_source: resolvedStatus.source,
        supply_source: row.supply_source,
        price_band: s27Row?.price_band ?? '',
        retail_price: s27Row?.price ?? null,
        reply_count: 0,
        stores: new Set(),
        weeks: new Set(),
        note_count: 0,
        auto_count: 0,
        reasons: new Map(),
        sample_note: '',
        latest_week: row.week_label,
      };
      skuMap.set(row.sku, skuAcc);
    } else {
      if (!skuAcc.sku_status && resolvedStatus.status) {
        skuAcc.sku_status = resolvedStatus.status;
        skuAcc.sku_status_source = resolvedStatus.source;
      }
      if (!skuAcc.supply_source && row.supply_source) {
        skuAcc.supply_source = row.supply_source;
      }
    }
    skuAcc.reply_count++;
    skuAcc.stores.add(row.site_code);
    skuAcc.weeks.add(row.week_label);
    if (row.source === 'auto') skuAcc.auto_count++;
    if (row.reason_note) {
      skuAcc.note_count++;
      if (!skuAcc.sample_note) skuAcc.sample_note = row.reason_note;
    }
    const sr = skuAcc.reasons.get(row.reason_code) ?? { code: row.reason_code, label: row.reason_label, count: 0 };
    sr.count++;
    skuAcc.reasons.set(row.reason_code, sr);

    // 按原因
    let rAcc = byReasonMap.get(row.reason_code);
    if (!rAcc) {
      rAcc = { code: row.reason_code, label: row.reason_label, count: 0, skus: new Map(), stores: new Set(), recent_notes: [] };
      byReasonMap.set(row.reason_code, rAcc);
    }
    rAcc.count++;
    rAcc.stores.add(row.site_code);
    let rSku = rAcc.skus.get(row.sku);
    if (!rSku) {
      rSku = { sku: row.sku, brand: row.brand, desc: row.desc, count: 0, stores: new Set() };
      rAcc.skus.set(row.sku, rSku);
    }
    rSku.count++;
    rSku.stores.add(row.site_code);
    if (row.reason_note && rAcc.recent_notes.length < 3) {
      rAcc.recent_notes.push({
        site_code: row.site_code,
        shop_name: shopName,
        week_label: row.week_label,
        sku: row.sku,
        note: row.reason_note,
      });
    }

    // 按店舖
    let stAcc = storeMap.get(row.site_code);
    if (!stAcc) {
      stAcc = {
        site_code: row.site_code,
        shop_name: shopName,
        om,
        reply_count: 0,
        skus: new Set(),
        reasons: new Map(),
        note_count: 0,
        auto_count: 0,
      };
      storeMap.set(row.site_code, stAcc);
    }
    stAcc.reply_count++;
    stAcc.skus.add(row.sku);
    if (row.reason_note) stAcc.note_count++;
    if (row.source === 'auto') stAcc.auto_count++;
    const str = stAcc.reasons.get(row.reason_code) ?? { code: row.reason_code, label: row.reason_label, count: 0 };
    str.count++;
    stAcc.reasons.set(row.reason_code, str);

    // 按 Buyer
    const buyerKey = row.buyer || '（未填 Buyer）';
    let bAcc = buyerMap.get(buyerKey);
    if (!bAcc) {
      bAcc = {
        buyer: buyerKey,
        reply_count: 0,
        skus: new Map(),
        stores: new Set(),
        reasons: new Map(),
        note_count: 0,
        auto_count: 0,
      };
      buyerMap.set(buyerKey, bAcc);
    }
    bAcc.reply_count++;
    bAcc.stores.add(row.site_code);
    if (row.reason_note) bAcc.note_count++;
    if (row.source === 'auto') bAcc.auto_count++;
    const bSku = bAcc.skus.get(row.sku) ?? { sku: row.sku, brand: row.brand, count: 0 };
    bSku.count++;
    bAcc.skus.set(row.sku, bSku);
    const br = bAcc.reasons.get(row.reason_code) ?? { code: row.reason_code, label: row.reason_label, count: 0 };
    br.count++;
    bAcc.reasons.set(row.reason_code, br);

    // 按 SKU Status
    const statusKey = resolvedStatus.status || '（未有狀態）';
    let sAcc = statusMap.get(statusKey);
    if (!sAcc) {
      sAcc = {
        sku_status: statusKey,
        reply_count: 0,
        skus: new Map(),
        stores: new Set(),
        reasons: new Map(),
        note_count: 0,
        auto_count: 0,
      };
      statusMap.set(statusKey, sAcc);
    }
    sAcc.reply_count++;
    sAcc.stores.add(row.site_code);
    if (row.reason_note) sAcc.note_count++;
    if (row.source === 'auto') sAcc.auto_count++;
    const sSku = sAcc.skus.get(row.sku) ?? { sku: row.sku, brand: row.brand, count: 0 };
    sSku.count++;
    sAcc.skus.set(row.sku, sSku);
    const sReason = sAcc.reasons.get(row.reason_code) ?? { code: row.reason_code, label: row.reason_label, count: 0 };
    sReason.count++;
    sAcc.reasons.set(row.reason_code, sReason);
  }

  const reasonDistribution: ZeroSalesReasonStatItem[] = [...reasonTotals.values()]
    .map((r) => ({
      code: r.code,
      label: r.label,
      count: r.count,
      pct: totalReplies > 0 ? r.count / totalReplies : 0,
    }))
    .sort((a, b) => b.count - a.count);

  const topReasonDist = [...reasonDistribution].sort((a, b) => b.count - a.count)[0];
  const frequentSkus = [...skuMap.values()].filter((s) => s.reply_count >= 3).length;

  const allSkus: ZeroSalesReplyHistorySkuRow[] = [...skuMap.values()].map((s) => {
    const reasonsSorted: ZeroSalesReasonStatItem[] = [...s.reasons.values()]
      .sort((a, b) => b.count - a.count)
      .map((x) => ({
        code: x.code,
        label: x.label,
        count: x.count,
        pct: s.reply_count > 0 ? x.count / s.reply_count : 0,
      }));
    const top = reasonsSorted[0] ?? { code: '', label: '—', count: 0, pct: 0 };
    return {
      sku: s.sku,
      brand: s.brand,
      desc: s.desc,
      buyer: s.buyer,
      mch1: s.mch1,
      sku_status: s.sku_status,
      sku_status_source: s.sku_status_source,
      supply_source: s.supply_source,
      price_band: s.price_band,
      retail_price: s.retail_price,
      s27: s27Snap.bySku.get(normalizeSkuKey(s.sku)) ?? null,
      reply_count: s.reply_count,
      store_count: s.stores.size,
      week_count: s.weeks.size,
      note_count: s.note_count,
      auto_count: s.auto_count,
      top_reason_code: top.code,
      top_reason_label: top.label,
      top_reason_count: top.count,
      top_reason_pct: top.pct,
      consensus_flag: s.stores.size >= 3 && top.pct >= 0.5,
      reasons: reasonsSorted,
      sample_note: s.sample_note,
      latest_week: s.latest_week,
    };
  });

  allSkus.sort((a, b) => {
    if (sort === 'stores') return b.store_count - a.store_count || b.reply_count - a.reply_count || a.sku.localeCompare(b.sku);
    if (sort === 'weeks') return b.week_count - a.week_count || b.reply_count - a.reply_count || a.sku.localeCompare(b.sku);
    if (sort === 'notes') return b.note_count - a.note_count || b.reply_count - a.reply_count || a.sku.localeCompare(b.sku);
    return b.reply_count - a.reply_count || b.store_count - a.store_count || a.sku.localeCompare(b.sku);
  });

  const visibleSkus = Number.isFinite(limit) ? allSkus.slice(0, limit) : allSkus;
  const visibleMatched = visibleSkus.filter((s) => s.s27 !== null).length;
  const visibleS27Meta: ZeroSalesS27Meta | null = s27Snap.meta
    ? { report_date: s27Snap.meta.report_date, matched: visibleMatched, requested: visibleSkus.length }
    : null;

  const byReason: ZeroSalesReplyHistoryByReasonRow[] = [...byReasonMap.values()]
    .map((r) => ({
      code: r.code,
      label: r.label,
      count: r.count,
      pct: totalReplies > 0 ? r.count / totalReplies : 0,
      sku_count: r.skus.size,
      store_count: r.stores.size,
      top_skus: [...r.skus.values()]
        .sort((a, b) => b.count - a.count || b.stores.size - a.stores.size)
        .slice(0, 5)
        .map((x) => ({
          sku: x.sku,
          brand: x.brand,
          desc: x.desc,
          count: x.count,
          store_count: x.stores.size,
        })),
      recent_notes: r.recent_notes,
    }))
    .sort((a, b) => b.count - a.count);

  const byStore: ZeroSalesReplyHistoryByStoreRow[] = [...storeMap.values()]
    .map((st) => {
      const reasonsSorted: ZeroSalesReasonStatItem[] = [...st.reasons.values()]
        .sort((a, b) => b.count - a.count)
        .map((x) => ({
          code: x.code,
          label: x.label,
          count: x.count,
          pct: st.reply_count > 0 ? x.count / st.reply_count : 0,
        }));
      const top = reasonsSorted[0] ?? { code: '', label: '—', count: 0, pct: 0 };
      return {
        site_code: st.site_code,
        shop_name: st.shop_name,
        om: st.om,
        reply_count: st.reply_count,
        sku_count: st.skus.size,
        top_reason_code: top.code,
        top_reason_label: top.label,
        top_reason_count: top.count,
        top_reason_pct: top.pct,
        reasons: reasonsSorted,
        note_count: st.note_count,
        auto_count: st.auto_count,
      };
    })
    .sort((a, b) => b.reply_count - a.reply_count || a.site_code.localeCompare(b.site_code));

  const byBuyer: ZeroSalesReplyHistoryByBuyerRow[] = [...buyerMap.values()]
    .map((b) => {
      const reasonsSorted: ZeroSalesReasonStatItem[] = [...b.reasons.values()]
        .sort((a, x) => x.count - a.count)
        .map((x) => ({
          code: x.code,
          label: x.label,
          count: x.count,
          pct: b.reply_count > 0 ? x.count / b.reply_count : 0,
        }));
      const top = reasonsSorted[0] ?? { code: '', label: '—', count: 0, pct: 0 };
      const skuEntries = [...b.skus.values()].sort((a, x) => x.count - a.count || a.sku.localeCompare(x.sku));
      return {
        buyer: b.buyer,
        reply_count: b.reply_count,
        sku_count: b.skus.size,
        frequent_sku_count: skuEntries.filter((x) => x.count >= 3).length,
        store_count: b.stores.size,
        top_reason_code: top.code,
        top_reason_label: top.label,
        top_reason_count: top.count,
        top_reason_pct: top.pct,
        reasons: reasonsSorted,
        top_skus: skuEntries.slice(0, 3),
        note_count: b.note_count,
        auto_count: b.auto_count,
      };
    })
    .sort((a, b) => b.reply_count - a.reply_count || a.buyer.localeCompare(b.buyer));

  const byStatus: ZeroSalesReplyHistoryByStatusRow[] = [...statusMap.values()]
    .map((st) => {
      const reasonsSorted: ZeroSalesReasonStatItem[] = [...st.reasons.values()]
        .sort((a, x) => x.count - a.count)
        .map((x) => ({
          code: x.code,
          label: x.label,
          count: x.count,
          pct: st.reply_count > 0 ? x.count / st.reply_count : 0,
        }));
      const top = reasonsSorted[0] ?? { code: '', label: '—', count: 0, pct: 0 };
      const skuEntries = [...st.skus.values()].sort((a, x) => x.count - a.count || a.sku.localeCompare(x.sku));
      return {
        sku_status: st.sku_status,
        reply_count: st.reply_count,
        sku_count: st.skus.size,
        frequent_sku_count: skuEntries.filter((x) => x.count >= 3).length,
        store_count: st.stores.size,
        top_reason_code: top.code,
        top_reason_label: top.label,
        top_reason_count: top.count,
        top_reason_pct: top.pct,
        reasons: reasonsSorted,
        top_skus: skuEntries.slice(0, 3),
        note_count: st.note_count,
        auto_count: st.auto_count,
      };
    })
    .sort((a, b) => b.reply_count - a.reply_count || a.sku_status.localeCompare(b.sku_status, 'zh-Hant'));

  return {
    report: {
      meta: {
        from_week: fromWeek,
        to_week: toWeek,
        week_count: weekSet.size,
        total_batches: totalBatches,
        total_replies: totalReplies,
        range,
        source,
      },
      kpi: {
        total_replies: totalReplies,
        auto_filled_count: autoCount,
        manual_count: totalReplies - autoCount,
        unique_skus: skuMap.size,
        frequent_skus: frequentSkus,
        top_reason_code: topReasonDist && topReasonDist.count > 0 ? topReasonDist.code : '',
        top_reason_label: topReasonDist && topReasonDist.count > 0 ? topReasonDist.label : '—',
        top_reason_count: topReasonDist ? topReasonDist.count : 0,
        top_reason_pct: topReasonDist ? topReasonDist.pct : 0,
        note_count: noteCount,
        note_pct: totalReplies > 0 ? noteCount / totalReplies : 0,
      },
      reason_options: reasonOptions,
      buyer_options: buyerOptions,
      sku_status_options: skuStatusOptions,
      price_band_options: priceBandOptions,
      reason_distribution: reasonDistribution,
      skus: visibleSkus,
      total_sku_count: allSkus.length,
      s27_meta: visibleS27Meta,
      by_reason: byReason,
      by_buyer: byBuyer,
      by_status: byStatus,
      by_store: byStore,
    },
    filtered,
  };
}

export async function getZeroSalesSkuReplyDetail(
  sku: string,
  filter: Omit<ZeroSalesReplyHistoryFilter, 'sort' | 'limit'> = {},
): Promise<ZeroSalesSkuReplyDetail | null> {
  const cleanSku = sku.trim();
  if (!cleanSku) return null;
  const range: ZeroSalesReplyHistoryRange =
    filter.range === '4w' || filter.range === '8w' || filter.range === '12w' ? filter.range : 'all';
  const [{ rows: rawRows, storeNameBySite, omBySite }, s27Snap] = await Promise.all([
    loadRawReplyHistory({ range, sku: cleanSku }),
    loadLatestS27Snapshot([cleanSku]),
  ]);
  const filtered = applyHistoryFilters(
    rawRows,
    {
      source: filter.source,
      buyer: filter.buyer,
      reason: filter.reason,
      skuStatus: filter.skuStatus,
      priceBand: filter.priceBand,
      q: filter.q,
    },
    storeNameBySite,
    omBySite,
    s27Snap.bySku,
  );
  if (!filtered.length) return null;

  const stores = new Set<string>();
  const weeks = new Set<string>();
  const items: ZeroSalesSkuReplyDetailItem[] = filtered.map((row) => {
    stores.add(row.site_code);
    weeks.add(row.week_label);
    return {
      week_label: row.week_label,
      batch_date: toHKDateString(row.batch_created_at),
      site_code: row.site_code,
      shop_name: storeNameBySite.get(row.site_code.toUpperCase()) || row.payload_shop || row.site_code,
      om: omBySite.get(row.site_code.toUpperCase()) || row.payload_om || '—',
      stock_qty: row.stock_qty,
      reason_code: row.reason_code,
      reason_label: row.reason_label,
      reason_note: row.reason_note,
      source: row.source,
      replied_at: row.replied_at,
      auto_filled_from_week: row.auto_filled_from_week,
    };
  });

  const first = filtered[0]!;
  const supplySource = filtered.find((row) => row.supply_source)?.supply_source ?? '';
  const s27Row = s27Snap.bySku.get(normalizeSkuKey(first.sku)) ?? null;
  const resolvedStatus = resolveRowSkuStatus(first, s27Snap.bySku);
  return {
    sku: first.sku,
    brand: first.brand,
    desc: first.desc,
    buyer: first.buyer,
    mch1: first.mch1,
    sku_status: resolvedStatus.status,
    sku_status_source: resolvedStatus.source,
    supply_source: supplySource,
    price_band: s27Row?.price_band ?? '',
    retail_price: s27Row?.price ?? null,
    s27: s27Row,
    s27_meta: s27Snap.meta,
    total_count: items.length,
    store_count: stores.size,
    week_count: weeks.size,
    items,
  };
}

export interface ZeroSalesReplyHistoryExportPrepared {
  report: ZeroSalesReplyHistoryReport;
  detailRows: RawReplyHistoryRow[];
  rawLoaded: Awaited<ReturnType<typeof loadRawReplyHistory>>;
  s27Snap: Awaited<ReturnType<typeof loadLatestS27Snapshot>>;
  rowCount: number;
  skuCount: number;
}

export async function prepareZeroSalesReplyHistoryExport(
  filter: ZeroSalesReplyHistoryFilter = {},
): Promise<ZeroSalesReplyHistoryExportPrepared> {
  const range: ZeroSalesReplyHistoryRange =
    filter.range === '4w' || filter.range === '8w' || filter.range === '12w' ? filter.range : 'all';
  const rawLoaded = await loadRawReplyHistory({ range });
  const allRawSkus = [...new Set(rawLoaded.rows.map((r) => r.sku))];
  const s27Snap = await loadLatestS27Snapshot(allRawSkus);
  const { report, filtered: detailRows } = computeZeroSalesReplyHistory(
    { ...filter, limit: Infinity },
    rawLoaded,
    s27Snap,
  );
  return {
    report,
    detailRows,
    rawLoaded,
    s27Snap,
    rowCount: detailRows.length,
    skuCount: report.skus.length,
  };
}

export async function writeZeroSalesReplyHistoryExcelToStream(
  stream: Writable,
  prepared: ZeroSalesReplyHistoryExportPrepared,
): Promise<void> {
  const { report, detailRows, rawLoaded, s27Snap } = prepared;
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream,
    useStyles: true,
    useSharedStrings: false,
  });
  wb.creator = 'RP Connect';
  wb.created = new Date();

  const headerFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FF072C4D' } };
  const headerFont = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };

  // Sheet 1: 經常出現 SKU 原因統計
  const ws1 = wb.addWorksheet('經常出現 SKU 原因統計', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  const s1Headers = [
    '排名', 'SKU', 'Brand', 'SKU Desc', 'Buyer', 'Adj. MCH1',
    'SKU Status', 'Supply Source', '零售價', '價格帶',
    'S27 報表日', '全線存貨件數', '在途採購單件數', '貨況判斷',
    '累計回覆次數', '涉及店數', '跨越週數',
    '最主要原因', '主要原因佔比', '多店同因提示',
    '全歷史原因分佈', '補充說明數', '代表性補充說明', '最後週次',
  ];
  ws1.columns = [8, 16, 18, 34, 16, 16, 14, 14, 11, 14, 12, 14, 16, 14, 13, 10, 10, 22, 13, 18, 42, 11, 34, 12].map((width) => ({ width }));
  const s1HeaderRow = ws1.addRow(s1Headers);
  s1HeaderRow.eachCell((cell) => { cell.fill = headerFill; cell.font = headerFont; });
  s1HeaderRow.commit();

  for (let idx = 0; idx < report.skus.length; idx += 1) {
    const s = report.skus[idx]!;
    const distText = s.reasons.map((x) => `${x.label}: ${x.count} (${Math.round(x.pct * 100)}%)`).join('；');
    ws1.addRow([
      idx + 1,
      sanitizeExcelFormulaCell(s.sku),
      sanitizeExcelFormulaCell(s.brand),
      sanitizeExcelFormulaCell(s.desc),
      sanitizeExcelFormulaCell(s.buyer),
      sanitizeExcelFormulaCell(s.mch1),
      sanitizeExcelFormulaCell(s.sku_status),
      sanitizeExcelFormulaCell(s.supply_source),
      s.retail_price !== null ? s.retail_price : '',
      sanitizeExcelFormulaCell(s.price_band),
      s.s27 ? sanitizeExcelFormulaCell(s.s27.report_date) : '',
      // 冇 S27 資料留空白，不寫 0：「未知」與「全公司真係冇貨」不可混
      s.s27 && s.s27.stock_qty !== null ? s.s27.stock_qty : '',
      s.s27 && s.s27.po_qty !== null ? s.s27.po_qty : '',
      s.s27 ? sanitizeExcelFormulaCell(s.s27.flag_label) : '',
      s.reply_count,
      s.store_count,
      s.week_count,
      sanitizeExcelFormulaCell(s.top_reason_label),
      `${(s.top_reason_pct * 100).toFixed(1)}%`,
      s.consensus_flag ? '多店同因·疑SKU問題' : '',
      sanitizeExcelFormulaCell(distText),
      s.note_count,
      sanitizeExcelFormulaCell(s.sample_note),
      sanitizeExcelFormulaCell(s.latest_week),
    ]).commit();
  }
  await ws1.commit();

  // Sheet 2: 歷次店舖回覆明細
  const ws2 = wb.addWorksheet('歷次店舖回覆明細', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  const s2Headers = [
    '週次', 'Site Code', '店舖名稱', 'OM', 'SKU', 'Brand', 'SKU Desc', 'Buyer',
    'SKU Status', '價格帶',
    '當時庫存 (CM)', '回覆原因', '店舖補充說明', '來源', '回覆時間',
  ];
  ws2.columns = [12, 11, 20, 14, 16, 18, 34, 16, 14, 14, 14, 22, 36, 14, 20].map((width) => ({ width }));
  const s2HeaderRow = ws2.addRow(s2Headers);
  s2HeaderRow.eachCell((cell) => { cell.fill = headerFill; cell.font = headerFont; });
  s2HeaderRow.commit();

  for (const row of detailRows) {
    const shopName = rawLoaded.storeNameBySite.get(row.site_code.toUpperCase()) || row.payload_shop || row.site_code;
    const om = rawLoaded.omBySite.get(row.site_code.toUpperCase()) || row.payload_om || '';
    const srcLabel = row.source === 'auto' ? '自動套用' : row.source === 'admin' ? '管理員/OM代填' : '店舖自行回覆';
    const rowStatus = resolveRowSkuStatus(row, s27Snap.bySku).status;
    const rowBand = resolveRowPriceBand(row, s27Snap.bySku);
    ws2.addRow([
      sanitizeExcelFormulaCell(row.week_label),
      sanitizeExcelFormulaCell(row.site_code),
      sanitizeExcelFormulaCell(shopName),
      sanitizeExcelFormulaCell(om),
      sanitizeExcelFormulaCell(row.sku),
      sanitizeExcelFormulaCell(row.brand),
      sanitizeExcelFormulaCell(row.desc),
      sanitizeExcelFormulaCell(row.buyer),
      sanitizeExcelFormulaCell(rowStatus),
      sanitizeExcelFormulaCell(rowBand),
      sanitizeExcelFormulaCell(row.stock_qty),
      sanitizeExcelFormulaCell(row.reason_label),
      sanitizeExcelFormulaCell(row.reason_note),
      srcLabel,
      sanitizeExcelFormulaCell(row.replied_at),
    ]).commit();
  }
  await ws2.commit();

  // Sheet 3: 按 Buyer 原因統計
  const ws3 = wb.addWorksheet('按 Buyer 原因統計', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  const s3Headers = [
    '排名', 'Buyer', '累計回覆次數', '涉及 SKU 數', '高頻 SKU (≥3次)', '涉及店舖數',
    '最主要原因', '主要原因佔比', '原因分佈摘要', 'Top 3 高頻 SKU', '補充說明數', '自動套用數',
  ];
  ws3.columns = [8, 18, 13, 12, 14, 11, 22, 13, 42, 38, 11, 11].map((width) => ({ width }));
  const s3HeaderRow = ws3.addRow(s3Headers);
  s3HeaderRow.eachCell((cell) => { cell.fill = headerFill; cell.font = headerFont; });
  s3HeaderRow.commit();

  for (let idx = 0; idx < report.by_buyer.length; idx += 1) {
    const b = report.by_buyer[idx]!;
    const distText = b.reasons.map((x) => `${x.label}: ${x.count} (${Math.round(x.pct * 100)}%)`).join('；');
    const topSkusText = b.top_skus.map((x) => `${x.sku}${x.brand ? ` ${x.brand}` : ''} (${x.count}次)`).join('、');
    ws3.addRow([
      idx + 1,
      sanitizeExcelFormulaCell(b.buyer),
      b.reply_count,
      b.sku_count,
      b.frequent_sku_count,
      b.store_count,
      sanitizeExcelFormulaCell(b.top_reason_label),
      `${(b.top_reason_pct * 100).toFixed(1)}%`,
      sanitizeExcelFormulaCell(distText),
      sanitizeExcelFormulaCell(topSkusText),
      b.note_count,
      b.auto_count,
    ]).commit();
  }
  await ws3.commit();

  // Sheet 4: 按 SKU Status 原因統計
  const ws4 = wb.addWorksheet('按 SKU Status 原因統計', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  const s4Headers = [
    '排名', 'SKU Status', '累計回覆次數', '涉及 SKU 數', '高頻 SKU (≥3次)', '涉及店舖數',
    '最主要原因', '主要原因佔比', '原因分佈摘要', 'Top 3 高頻 SKU', '補充說明數', '自動套用數',
  ];
  ws4.columns = [8, 18, 13, 12, 14, 11, 22, 13, 42, 38, 11, 11].map((width) => ({ width }));
  const s4HeaderRow = ws4.addRow(s4Headers);
  s4HeaderRow.eachCell((cell) => { cell.fill = headerFill; cell.font = headerFont; });
  s4HeaderRow.commit();

  for (let idx = 0; idx < report.by_status.length; idx += 1) {
    const st = report.by_status[idx]!;
    const distText = st.reasons.map((x) => `${x.label}: ${x.count} (${Math.round(x.pct * 100)}%)`).join('；');
    const topSkusText = st.top_skus.map((x) => `${x.sku}${x.brand ? ` ${x.brand}` : ''} (${x.count}次)`).join('、');
    ws4.addRow([
      idx + 1,
      sanitizeExcelFormulaCell(st.sku_status),
      st.reply_count,
      st.sku_count,
      st.frequent_sku_count,
      st.store_count,
      sanitizeExcelFormulaCell(st.top_reason_label),
      `${(st.top_reason_pct * 100).toFixed(1)}%`,
      sanitizeExcelFormulaCell(distText),
      sanitizeExcelFormulaCell(topSkusText),
      st.note_count,
      st.auto_count,
    ]).commit();
  }
  await ws4.commit();
  await wb.commit();
}

export async function buildZeroSalesReplyHistoryExcelBuffer(
  filter: ZeroSalesReplyHistoryFilter = {},
): Promise<{ buffer: Buffer; rowCount: number; skuCount: number }> {
  const prepared = await prepareZeroSalesReplyHistoryExport(filter);
  const pass = new PassThrough();
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    pass.on('data', (chunk: Buffer) => chunks.push(chunk));
    pass.on('end', () => resolve(Buffer.concat(chunks)));
    pass.on('error', reject);
  });
  try {
    await writeZeroSalesReplyHistoryExcelToStream(pass, prepared);
    return {
      buffer: await done,
      rowCount: prepared.rowCount,
      skuCount: prepared.skuCount,
    };
  } catch (err) {
    pass.destroy(err instanceof Error ? err : new Error(String(err)));
    throw err;
  }
}
