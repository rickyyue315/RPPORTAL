import type { PoolClient } from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { getEffectiveOmBySite } from './effectiveOm.js';
import { toHKDateString, toHKString } from '../lib/time.js';
import {
  DESIGNATED_SKU_MAX_REPLY_FIELDS,
  DESIGNATED_SKU_REPLY_TEXT_MAX,
  SAFETY_DECISION_AGREE,
  SAFETY_DECISION_DISAGREE,
  normalizeReplyFields,
  normalizeReplyValues,
  normalizeYearCode,
  type DesignatedSkuReplyField,
  type DesignatedSkuReplyMode,
  type DesignatedSkuReplyScope,
} from '../lib/designatedSku.js';

/**
 * 指定 SKU 回覆 — 資料存取
 *
 * 一個「事項」= 一批次內同一店舖（designated_sku_matters），內含多個 SKU
 * （designated_sku_items）。店舖一次過為事項內每個 SKU 填寫年期及可調撥件數，
 * 全部 SKU 已回覆（或標示「無可調撥」）才算事項完成。
 *
 * 權限：店舖一律以 site_code 在 SQL 層隔離；管理員操作不受店舖限制。
 */

export const DESIGNATED_SKU_MAX_LINES = 20;
export const DESIGNATED_SKU_MAX_QTY = 9999;
export const DESIGNATED_SKU_NOTE_MAX = 2000;

export interface DesignatedSkuReplyLine {
  year_code: string;
  qty: number;
}

export interface DesignatedSkuMatterItem {
  id: string;
  matter_id: string;
  site_code: string;
  sku: string;
  product_hierarchy: string;
  description: string;
  stock_qty: number | null;
  payload: Record<string, string>;
  status: 'pending' | 'replied';
  /** 店舖明確表示此 SKU 沒有可調撥件數（與未回覆區分） */
  no_transfer: boolean;
  reply_note: string;
  reply_total: number | null;
  reply_line_count: number;
  /** 自定回覆欄位值（key 對應批次 reply_fields） */
  reply_values: Record<string, string>;
  replied_at: string | null;
  replied_by: string | null;
  reply_count: number;
  admin_edited_at: string | null;
  admin_edited_by: string;
  created_at: string;
  updated_at: string;
  lines: DesignatedSkuReplyLine[];
}

export interface DesignatedSkuMatter {
  id: string;
  batch_id: string;
  matter_code: string;
  site_code: string;
  shop: string;
  batch_code: string;
  subject: string;
  matter_type: string;
  instructions: string;
  due_at: string | null;
  /** 已過截止時間（未封存但 due_at 已過） */
  is_expired: boolean;
  reference: string;
  batch_note: string;
  settings: Record<string, unknown>;
  batch_created_at: string;
  batch_closed_at: string | null;
  is_open: boolean;
  /** 全部 SKU 已回覆（或標示無可調撥）才算是 replied */
  status: 'pending' | 'replied';
  /** 回覆內容：年期／可調撥件數、純自定欄位、或兩者 */
  reply_mode: DesignatedSkuReplyMode;
  /** 欄位套用層級：逐個 SKU 回覆 / 全店回覆一次 */
  reply_scope: DesignatedSkuReplyScope;
  /** 批次定義的回覆欄位（最多 10 個） */
  reply_fields: DesignatedSkuReplyField[];
  item_count: number;
  replied_item_count: number;
  reply_total: number;
  replied_at: string | null;
  replied_by: string;
  items: DesignatedSkuMatterItem[];
}

export interface DesignatedSkuBatchRow {
  id: string;
  batch_code: string;
  subject: string;
  matter_type: string;
  instructions: string;
  due_at: string | null;
  /** 已過截止時間（未封存但 due_at 已過） */
  is_expired: boolean;
  reference: string;
  note: string;
  settings: Record<string, unknown>;
  /** 回覆模式與欄位（批次層級） */
  reply_mode: DesignatedSkuReplyMode;
  reply_scope: DesignatedSkuReplyScope;
  reply_fields: DesignatedSkuReplyField[];
  source_filename: string;
  row_count: number;
  store_count: number;
  matter_count: number;
  skipped_rows: number;
  warn_count: number;
  created_by: string;
  created_at: string;
  closed_at: string | null;
  closed_by: string;
  close_reason: string;
  is_open: boolean;
  replied_count: number;
  pending_count: number;
  /** 店舖層面（同一批次同一店舖只有一個事項，所以通常等於事項數） */
  replied_store_count: number;
  pending_store_count: number;
}

export class DesignatedSkuError extends Error {}
export class DesignatedSkuNotFoundError extends DesignatedSkuError {}
export class DesignatedSkuForbiddenError extends DesignatedSkuError {}
export class DesignatedSkuClosedError extends DesignatedSkuError {}

/** DB 回來的回覆模式一律經此收斂，避免舊資料或未知值流入前端 */
function normalizeReplyMode(value: unknown): DesignatedSkuReplyMode {
  if (value === 'custom' || value === 'mixed' || value === 'safety') return value;
  return 'stock_year';
}

/** 香港時間「YYYY-MM-DD HH:mm」，供前台顯示及 datetime-local 回填 */
function hkDateTime(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  return toHKString(value).slice(0, 16);
}

/** 判斷時間值是否已過去（容許 pg 回來的是 Date 或字串） */
function isPast(value: unknown): boolean {
  if (!value) return false;
  const d = value instanceof Date ? value : new Date(String(value));
  return !Number.isNaN(d.getTime()) && d.getTime() <= Date.now();
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return value as Record<string, unknown>;
}

function asStringRecord(value: unknown): Record<string, string> {
  const raw = asRecord(value);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) out[k] = v === null || v === undefined ? '' : String(v);
  return out;
}

const MATTER_SELECT = `
  SELECT m.*, b.batch_code, b.subject, b.matter_type, b.instructions, b.due_at, b.reference,
         b.note AS batch_note, b.settings, b.created_at AS batch_created_at,
         b.closed_at AS batch_closed_at, b.reply_mode, b.reply_scope, b.reply_fields, s.shop,
         (b.closed_at IS NULL AND (b.due_at IS NULL OR b.due_at > now())) AS is_open_now
    FROM designated_sku_matters m
    JOIN designated_sku_batches b ON b.id = m.batch_id
    LEFT JOIN stores s ON s.site_code = m.site_code
`;

interface MatterBase {
  id: string;
  batch_id: string;
  matter_code: string;
  site_code: string;
  shop: string;
  batch_code: string;
  subject: string;
  matter_type: string;
  instructions: string;
  due_at: string | null;
  /** 已過截止時間（未封存但 due_at 已過） */
  is_expired: boolean;
  reference: string;
  batch_note: string;
  settings: Record<string, unknown>;
  batch_created_at: string;
  batch_closed_at: string | null;
  is_open: boolean;
  reply_mode: DesignatedSkuReplyMode;
  reply_scope: DesignatedSkuReplyScope;
  reply_fields: DesignatedSkuReplyField[];
}

function mapMatterBase(row: Record<string, unknown>): MatterBase {
  const m = row as unknown as MatterBase;
  return {
    ...m,
    settings: asRecord(m.settings),
    due_at: hkDateTime(m.due_at as unknown as string | Date | null),
    batch_created_at: toHKString(m.batch_created_at as unknown as string),
    batch_closed_at: m.batch_closed_at ? toHKString(m.batch_closed_at as unknown as string) : null,
    is_open: Boolean((row as Record<string, unknown>).is_open_now),
    is_expired: !m.batch_closed_at && Boolean((row as Record<string, unknown>).due_at) && !(row as Record<string, unknown>).is_open_now,
    shop: m.shop ?? '',
    reply_mode: normalizeReplyMode(m.reply_mode),
    reply_scope: m.reply_scope === 'matter' ? 'matter' : 'item',
    reply_fields: normalizeReplyFields(m.reply_fields),
  };
}

function mapItem(row: Record<string, unknown>): DesignatedSkuMatterItem {
  const item = row as unknown as DesignatedSkuMatterItem;
  return {
    ...item,
    stock_qty: item.stock_qty === null || item.stock_qty === undefined ? null : Number(item.stock_qty),
    reply_total: item.reply_total === null || item.reply_total === undefined ? null : Number(item.reply_total),
    reply_line_count: Number(item.reply_line_count ?? 0),
    reply_count: Number(item.reply_count ?? 0),
    no_transfer: Boolean(item.no_transfer),
    payload: asStringRecord(item.payload),
    reply_values: asStringRecord(item.reply_values),
    replied_at: item.replied_at ? toHKString(item.replied_at as unknown as string) : null,
    admin_edited_at: item.admin_edited_at ? toHKString(item.admin_edited_at as unknown as string) : null,
    admin_edited_by: item.admin_edited_by ?? '',
    created_at: toHKString(item.created_at as unknown as string),
    updated_at: toHKString(item.updated_at as unknown as string),
    lines: [],
  };
}

/** 把 SKU 明細及年期掛到事項，並推導事項狀態 */
async function attachItems(bases: MatterBase[]): Promise<DesignatedSkuMatter[]> {
  if (!bases.length) return [];
  const ids = bases.map((b) => b.id);
  const itemRows = await query(
    `SELECT * FROM designated_sku_items WHERE matter_id = ANY($1::uuid[]) ORDER BY matter_id, sku`,
    [ids],
  );
  const items = itemRows.rows.map(mapItem);

  if (items.length) {
    const lineRows = await query<{ item_id: string; year_code: string; qty: number }>(
      `SELECT item_id, year_code, qty FROM designated_sku_reply_lines
        WHERE item_id = ANY($1::uuid[]) ORDER BY year_code`,
      [items.map((it) => it.id)],
    );
    const byItem = new Map<string, DesignatedSkuReplyLine[]>();
    for (const line of lineRows.rows) {
      const list = byItem.get(line.item_id) ?? [];
      list.push({ year_code: line.year_code, qty: Number(line.qty) });
      byItem.set(line.item_id, list);
    }
    for (const item of items) item.lines = byItem.get(item.id) ?? [];
  }

  const byMatter = new Map<string, DesignatedSkuMatterItem[]>();
  for (const item of items) {
    const list = byMatter.get(item.matter_id) ?? [];
    list.push(item);
    byMatter.set(item.matter_id, list);
  }

  return bases.map((base) => {
    const matterItems = byMatter.get(base.id) ?? [];
    const repliedItems = matterItems.filter((it) => it.status === 'replied');
    const repliedAt = repliedItems
      .map((it) => it.replied_at)
      .filter((v): v is string => Boolean(v))
      .sort()
      .pop() ?? null;
    const repliedBy = [...new Set(repliedItems.map((it) => it.replied_by ?? '').filter(Boolean))].join('、');
    return {
      ...base,
      status: matterItems.length > 0 && repliedItems.length === matterItems.length ? 'replied' : 'pending',
      item_count: matterItems.length,
      replied_item_count: repliedItems.length,
      reply_total: matterItems.reduce((sum, it) => sum + (it.reply_total ?? 0), 0),
      replied_at: repliedAt,
      replied_by: repliedBy,
      items: matterItems,
    };
  });
}

async function nextBatchCode(client: PoolClient): Promise<string> {
  const r = await client.query<{ seq: string }>("SELECT nextval('designated_sku_batch_seq')::text AS seq");
  const seq = Number(r.rows[0]?.seq ?? 0);
  const stamp = toHKDateString(new Date()).replace(/-/g, '').slice(2);
  return `DSKU-${stamp}-${String(seq).padStart(4, '0')}`;
}

export interface CreateDesignatedSkuBatchInput {
  subject: string;
  matterType?: string;
  instructions?: string;
  dueAt?: string | null;
  reference?: string;
  note?: string;
  settings?: Record<string, unknown>;
  /** 回覆內容模式；預設 stock_year（與舊批次一致） */
  replyMode?: DesignatedSkuReplyMode;
  /** item = 逐個 SKU 回覆（預設）；matter = 全店回覆一次 */
  replyScope?: DesignatedSkuReplyScope;
  /** 自定回覆欄位（最多 10 個） */
  replyFields?: DesignatedSkuReplyField[];
  sourceFilename: string;
  rows: Array<{
    siteCode: string;
    sku: string;
    hierarchy: string;
    description: string;
    stockQty: number | null;
    data: Record<string, string>;
  }>;
  skippedRows: number;
  warnCount: number;
  contentHash: string;
  createdBy: string;
}

export async function createBatch(
  input: CreateDesignatedSkuBatchInput,
): Promise<{ batchId: string; batchCode: string; matterCodes: string[] }> {
  return withTransaction(async (client) => {
    const batchCode = await nextBatchCode(client);
    const ins = await client.query<{ id: string }>(
      `INSERT INTO designated_sku_batches
         (batch_code, subject, matter_type, instructions, due_at, reference, note, settings,
          reply_mode, reply_scope, reply_fields,
          source_filename, row_count, store_count, skipped_rows, warn_count, content_hash, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       RETURNING id`,
      [
        batchCode,
        input.subject,
        input.matterType || 'stock_year_breakdown',
        input.instructions ?? '',
        input.dueAt || null,
        input.reference ?? '',
        input.note ?? '',
        JSON.stringify(input.settings ?? {}),
        input.replyMode ?? 'stock_year',
        input.replyScope ?? 'item',
        JSON.stringify(input.replyFields ?? []),
        input.sourceFilename,
        input.rows.length,
        0,
        input.skippedRows,
        input.warnCount,
        input.contentHash,
        input.createdBy,
      ],
    );
    const batchId = ins.rows[0]!.id;

    // 按店舖分組：同一店舖的多個 SKU 歸入同一個事項
    const siteOrder: string[] = [];
    const bySite = new Map<string, CreateDesignatedSkuBatchInput['rows']>();
    for (const row of input.rows) {
      if (!bySite.has(row.siteCode)) {
        siteOrder.push(row.siteCode);
        bySite.set(row.siteCode, []);
      }
      bySite.get(row.siteCode)!.push(row);
    }

    const matterCodes: string[] = [];
    for (let i = 0; i < siteOrder.length; i += 1) {
      const siteCode = siteOrder[i]!;
      const matterCode = `${batchCode}-${String(i + 1).padStart(2, '0')}`;
      matterCodes.push(matterCode);
      const matter = await client.query<{ id: string }>(
        `INSERT INTO designated_sku_matters (batch_id, matter_code, site_code)
         VALUES ($1, $2, $3) RETURNING id`,
        [batchId, matterCode, siteCode],
      );
      const matterId = matter.rows[0]!.id;
      for (const row of bySite.get(siteCode)!) {
        await client.query(
          `INSERT INTO designated_sku_items
             (batch_id, matter_id, site_code, sku, product_hierarchy, description, stock_qty, payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (batch_id, site_code, sku) DO NOTHING`,
          [
            batchId,
            matterId,
            row.siteCode,
            row.sku,
            row.hierarchy,
            row.description,
            row.stockQty,
            JSON.stringify(row.data),
          ],
        );
      }
    }

    await client.query(
      `UPDATE designated_sku_batches SET store_count = $2 WHERE id = $1`,
      [batchId, siteOrder.length],
    );

    return { batchId, batchCode, matterCodes };
  });
}

export async function findBatchByContentHash(
  contentHash: string,
): Promise<{ id: string; batch_code: string; created_at: string } | null> {
  if (!contentHash) return null;
  const r = await query<{ id: string; batch_code: string; created_at: string }>(
    `SELECT id, batch_code, created_at FROM designated_sku_batches
      WHERE content_hash = $1 ORDER BY created_at DESC LIMIT 1`,
    [contentHash],
  );
  const row = r.rows[0];
  return row ? { ...row, created_at: toHKString(row.created_at) } : null;
}

function mapBatch(row: Record<string, unknown>): DesignatedSkuBatchRow {
  const b = row as unknown as DesignatedSkuBatchRow;
  return {
    ...b,
    due_at: hkDateTime(b.due_at as unknown as string | Date | null),
    settings: asRecord(b.settings),
    reply_mode: normalizeReplyMode(b.reply_mode),
    reply_scope: b.reply_scope === 'matter' ? 'matter' : 'item',
    reply_fields: normalizeReplyFields(b.reply_fields),
    created_at: toHKString(b.created_at as unknown as string),
    closed_at: b.closed_at ? toHKString(b.closed_at as unknown as string) : null,
    is_open: Boolean((row as Record<string, unknown>).is_open_now),
    is_expired: !b.closed_at && Boolean((row as Record<string, unknown>).due_at) && !(row as Record<string, unknown>).is_open_now,
    replied_count: Number(b.replied_count ?? 0),
    pending_count: Number(b.pending_count ?? 0),
    replied_store_count: Number(b.replied_store_count ?? 0),
    pending_store_count: Number(b.pending_store_count ?? 0),
    matter_count: Number(b.matter_count ?? 0),
    row_count: Number(b.row_count ?? 0),
    store_count: Number(b.store_count ?? 0),
  };
}

const BATCH_COUNT_SELECT = `
            (SELECT count(*)::int FROM designated_sku_matters m WHERE m.batch_id = b.id) AS matter_count,
            (
              SELECT count(*)::int FROM designated_sku_matters m
               WHERE m.batch_id = b.id
                 AND EXISTS (
                   SELECT 1 FROM designated_sku_items i
                    WHERE i.matter_id = m.id AND i.status = 'pending'
                 )
            ) AS pending_count,
            (
              SELECT count(*)::int FROM designated_sku_matters m
               WHERE m.batch_id = b.id
                 AND NOT EXISTS (
                   SELECT 1 FROM designated_sku_items i
                    WHERE i.matter_id = m.id AND i.status = 'pending'
                 )
            ) AS replied_count,
            (
              SELECT count(DISTINCT m.site_code)::int FROM designated_sku_matters m
               WHERE m.batch_id = b.id
                 AND NOT EXISTS (
                   SELECT 1 FROM designated_sku_items i
                    WHERE i.matter_id = m.id AND i.status = 'pending'
                 )
            ) AS replied_store_count,
            (
              SELECT count(DISTINCT m.site_code)::int FROM designated_sku_matters m
               WHERE m.batch_id = b.id
                 AND EXISTS (
                   SELECT 1 FROM designated_sku_items i
                    WHERE i.matter_id = m.id AND i.status = 'pending'
                 )
            ) AS pending_store_count
`;

export interface DesignatedSkuBatchPage {
  batches: DesignatedSkuBatchRow[];
  total: number;
  page: number;
  totalPages: number;
}

export async function listBatchesPage(opts: { page?: number; pageSize?: number } = {}): Promise<DesignatedSkuBatchPage> {
  const page = Math.max(1, Math.trunc(opts.page ?? 1) || 1);
  const pageSize = Math.min(100, Math.max(1, Math.trunc(opts.pageSize ?? 20) || 20));
  const offset = (page - 1) * pageSize;
  const count = await query<{ total: string }>('SELECT count(*)::text AS total FROM designated_sku_batches');
  const total = Number(count.rows[0]?.total ?? 0);
  const rows = await query(
    `SELECT b.*, (b.closed_at IS NULL AND (b.due_at IS NULL OR b.due_at > now())) AS is_open_now, ${BATCH_COUNT_SELECT}
       FROM designated_sku_batches b
      ORDER BY b.created_at DESC, b.batch_code DESC
      LIMIT $1 OFFSET $2`,
    [pageSize, offset],
  );
  return {
    batches: rows.rows.map(mapBatch),
    total,
    page,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

export async function getBatch(batchId: string): Promise<DesignatedSkuBatchRow | null> {
  const r = await query(
    `SELECT b.*, (b.closed_at IS NULL AND (b.due_at IS NULL OR b.due_at > now())) AS is_open_now, ${BATCH_COUNT_SELECT} FROM designated_sku_batches b WHERE b.id = $1`,
    [batchId],
  );
  return r.rows[0] ? mapBatch(r.rows[0]) : null;
}

export async function listBatchesForSelect(): Promise<Array<{ id: string; batch_code: string; subject: string }>> {
  const r = await query<{ id: string; batch_code: string; subject: string }>(
    `SELECT id, batch_code, subject FROM designated_sku_batches
      ORDER BY created_at DESC, batch_code DESC LIMIT 200`,
  );
  return r.rows;
}

export async function listBatchMatters(
  batchId: string,
  opts: { siteCode?: string; status?: string } = {},
): Promise<DesignatedSkuMatter[]> {
  const where = ['m.batch_id = $1'];
  const params: unknown[] = [batchId];
  if (opts.siteCode) {
    params.push(opts.siteCode);
    where.push(`m.site_code = $${params.length}`);
  }
  const r = await query(
    `${MATTER_SELECT} WHERE ${where.join(' AND ')} ORDER BY m.matter_code LIMIT 2000`,
    params,
  );
  const matters = await attachItems(r.rows.map(mapMatterBase));
  if (opts.status === 'pending' || opts.status === 'replied') {
    return matters.filter((m) => m.status === opts.status);
  }
  return matters;
}

export async function getMatterById(batchId: string, matterId: string): Promise<DesignatedSkuMatter> {
  const r = await query(`${MATTER_SELECT} WHERE m.batch_id = $1 AND m.id = $2`, [batchId, matterId]);
  const row = r.rows[0];
  if (!row) throw new DesignatedSkuNotFoundError('找不到此事項，可能已被刪除');
  const [matter] = await attachItems([mapMatterBase(row)]);
  return matter!;
}

export interface DesignatedSkuExportFilter {
  batchId?: string;
  siteCode?: string;
  status?: 'pending' | 'replied';
}

export async function listMattersForExport(
  filter: DesignatedSkuExportFilter = {},
): Promise<DesignatedSkuMatter[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.batchId) {
    params.push(filter.batchId);
    where.push(`m.batch_id = $${params.length}`);
  }
  if (filter.siteCode) {
    params.push(filter.siteCode);
    where.push(`m.site_code = $${params.length}`);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const r = await query(
    `${MATTER_SELECT} ${clause} ORDER BY b.created_at DESC, m.matter_code LIMIT 5000`,
    params,
  );
  const matters = await attachItems(r.rows.map(mapMatterBase));
  if (filter.status) return matters.filter((m) => m.status === filter.status);
  return matters;
}

/** 最新一個批次（總覽第二行用） */
export interface DesignatedSkuSummaryBatch {
  batch_code: string;
  subject: string;
  created_at: string;
  is_open: boolean;
  is_expired: boolean;
  matter_count: number;
  item_count: number;
  /** 已回覆的 SKU 行數 */
  replied_item_count: number;
  /** 仍未回覆的 SKU 行數（按批次開放狀態歸入「可回覆」或「逾期」） */
  pending_item_count: number;
  replied_count: number;
  pending_count: number;
  store_count: number;
  pending_store_count: number;
}

export interface DesignatedSkuSummary {
  batch_count: number;
  open_batch_count: number;
  matter_count: number;
  item_count: number;
  /** 已回覆的 SKU 行數（事項層面已回覆 = 該事項全部 SKU 都已回覆） */
  replied_item_count: number;
  replied_count: number;
  pending_count: number;
  /** 未回覆但批次仍開放（未封存、未過截止）→ 可回覆待辦 */
  open_pending_count: number;
  /** 未回覆而批次已封存或已過截止 → 逾期未回覆 */
  overdue_count: number;
  /** 可回覆的未回覆 SKU 行數 */
  open_pending_item_count: number;
  /** 逾期未回覆的 SKU 行數 */
  overdue_item_count: number;
  store_count: number;
  pending_store_count: number;
  latest_batch: DesignatedSkuSummaryBatch | null;
}

export async function getSummary(): Promise<DesignatedSkuSummary> {
  // 事項層面的「未回覆」：該事項仍有 pending 的 SKU 行；
  // 再用批次的 closed_at / due_at 判斷這條待辦是否仍然可回覆（逾期另計，參考零銷售口徑）。
  const r = await query<Record<string, string>>(
    `WITH m AS (
       SELECT m.id, m.site_code,
              b.closed_at, b.due_at,
              count(i.id)::int AS item_count,
              count(i.id) FILTER (WHERE i.status = 'replied')::int AS replied_items,
              count(i.id) FILTER (WHERE i.status = 'pending')::int AS pending_items,
              count(i.id) FILTER (
                WHERE i.status = 'pending'
                  AND b.closed_at IS NULL AND (b.due_at IS NULL OR b.due_at > now())
              )::int AS open_pending_items,
              count(i.id) FILTER (
                WHERE i.status = 'pending'
                  AND NOT (b.closed_at IS NULL AND (b.due_at IS NULL OR b.due_at > now()))
              )::int AS overdue_items
         FROM designated_sku_matters m
         JOIN designated_sku_batches b ON b.id = m.batch_id
         LEFT JOIN designated_sku_items i ON i.matter_id = m.id
        GROUP BY m.id, m.site_code, b.closed_at, b.due_at
     ), k AS (
       SELECT *, (closed_at IS NULL AND (due_at IS NULL OR due_at > now())) AS is_open
         FROM m
     )
     SELECT
       (SELECT count(*)::text FROM designated_sku_batches) AS batch_count,
       (SELECT count(*)::text FROM designated_sku_batches WHERE closed_at IS NULL AND (due_at IS NULL OR due_at > now())) AS open_batch_count,
       count(*)::text AS matter_count,
       COALESCE(sum(item_count), 0)::text AS item_count,
       COALESCE(sum(replied_items), 0)::text AS replied_item_count,
       count(*) FILTER (WHERE pending_items = 0)::text AS replied_count,
       count(*) FILTER (WHERE pending_items > 0)::text AS pending_count,
       count(*) FILTER (WHERE pending_items > 0 AND is_open)::text AS open_pending_count,
       count(*) FILTER (WHERE pending_items > 0 AND NOT is_open)::text AS overdue_count,
       COALESCE(sum(open_pending_items), 0)::text AS open_pending_item_count,
       COALESCE(sum(overdue_items), 0)::text AS overdue_item_count,
       count(DISTINCT site_code)::text AS store_count,
       count(DISTINCT site_code) FILTER (WHERE pending_items > 0)::text AS pending_store_count
     FROM k`,
  );
  const row = r.rows[0] ?? {};
  const latest = await getLatestBatchSummary();
  return {
    batch_count: Number(row.batch_count ?? 0),
    open_batch_count: Number(row.open_batch_count ?? 0),
    matter_count: Number(row.matter_count ?? 0),
    item_count: Number(row.item_count ?? 0),
    replied_item_count: Number(row.replied_item_count ?? 0),
    replied_count: Number(row.replied_count ?? 0),
    pending_count: Number(row.pending_count ?? 0),
    open_pending_count: Number(row.open_pending_count ?? 0),
    overdue_count: Number(row.overdue_count ?? 0),
    open_pending_item_count: Number(row.open_pending_item_count ?? 0),
    overdue_item_count: Number(row.overdue_item_count ?? 0),
    store_count: Number(row.store_count ?? 0),
    pending_store_count: Number(row.pending_store_count ?? 0),
    latest_batch: latest,
  };
}

async function getLatestBatchSummary(): Promise<DesignatedSkuSummaryBatch | null> {
  const r = await query<Record<string, unknown>>(
    `SELECT b.batch_code, b.subject, b.created_at, b.closed_at, b.due_at,
            (b.closed_at IS NULL AND (b.due_at IS NULL OR b.due_at > now())) AS is_open_now,
            (SELECT count(*)::int FROM designated_sku_matters m WHERE m.batch_id = b.id) AS matter_count,
            (SELECT count(*)::int FROM designated_sku_items i
               JOIN designated_sku_matters m ON m.id = i.matter_id
              WHERE m.batch_id = b.id) AS item_count,
            (SELECT count(*)::int FROM designated_sku_items i
               JOIN designated_sku_matters m ON m.id = i.matter_id
              WHERE m.batch_id = b.id AND i.status = 'replied') AS replied_item_count,
            (SELECT count(*)::int FROM designated_sku_items i
               JOIN designated_sku_matters m ON m.id = i.matter_id
              WHERE m.batch_id = b.id AND i.status = 'pending') AS pending_item_count,
            (SELECT count(*)::int FROM designated_sku_matters m
              WHERE m.batch_id = b.id
                AND NOT EXISTS (
                  SELECT 1 FROM designated_sku_items i
                   WHERE i.matter_id = m.id AND i.status = 'pending'
                )) AS replied_count,
            (SELECT count(*)::int FROM designated_sku_matters m
              WHERE m.batch_id = b.id
                AND EXISTS (
                  SELECT 1 FROM designated_sku_items i
                   WHERE i.matter_id = m.id AND i.status = 'pending'
                )) AS pending_count,
            (SELECT count(DISTINCT m.site_code)::int FROM designated_sku_matters m
              WHERE m.batch_id = b.id) AS store_count,
            (SELECT count(DISTINCT m.site_code)::int FROM designated_sku_matters m
              WHERE m.batch_id = b.id
                AND EXISTS (
                  SELECT 1 FROM designated_sku_items i
                   WHERE i.matter_id = m.id AND i.status = 'pending'
                )) AS pending_store_count
       FROM designated_sku_batches b
      ORDER BY b.created_at DESC, b.batch_code DESC
      LIMIT 1`,
  );
  const b = r.rows[0];
  if (!b) return null;
  const isOpen = Boolean(b.is_open_now);
  return {
    batch_code: String(b.batch_code ?? ''),
    subject: String(b.subject ?? ''),
    created_at: toHKString(b.created_at as unknown as string),
    is_open: isOpen,
    is_expired: !b.closed_at && Boolean(b.due_at) && !isOpen,
    matter_count: Number(b.matter_count ?? 0),
    item_count: Number(b.item_count ?? 0),
    replied_item_count: Number(b.replied_item_count ?? 0),
    pending_item_count: Number(b.pending_item_count ?? 0),
    replied_count: Number(b.replied_count ?? 0),
    pending_count: Number(b.pending_count ?? 0),
    store_count: Number(b.store_count ?? 0),
    pending_store_count: Number(b.pending_store_count ?? 0),
  };
}

/* ---------------------------------------------------------------------------
   待回覆店舖（按 OM）— 對照零銷售統計面板
   只計仍可回覆的事項（批次未封存、未過 due_at）；已封存／已截止的未回覆屬逾期，
   不應再叫人跟。OM 跟隨「最後上載的存貨報表」，與零銷售後台同一口徑。
   --------------------------------------------------------------------------- */

/** 事項仍可回覆（與 is_open 同一定義） */
const MATTER_OPEN_SQL = '(b.closed_at IS NULL AND (b.due_at IS NULL OR b.due_at > now()))';

export interface DesignatedSkuPendingOmRow {
  om: string;
  /** 該 OM 在範圍內有事的店舖總數（含已完成的） */
  stores_total: number;
  /** 仍有未回覆事項的店舖數 */
  stores_pending: number;
  /** 未回覆事項數 */
  matters_pending: number;
  /** 未回覆 SKU 行數 */
  pending_items: number;
}

export interface DesignatedSkuPendingStoreRow {
  site_code: string;
  shop: string;
  om: string;
  matter_code: string;
  batch_code: string;
  due_at: string | null;
  total_items: number;
  pending_items: number;
}

function omOf(map: Map<string, { om: string }>, siteCode: string): string {
  return map.get(String(siteCode || '').toUpperCase())?.om || '（未設定）';
}

/** 按 OM 匯總待回覆店舖；只回傳仍有未回覆事項的 OM */
export async function getPendingByOm(batchId?: string): Promise<DesignatedSkuPendingOmRow[]> {
  const params: unknown[] = [];
  let batchFilter = '';
  if (batchId) {
    params.push(batchId);
    batchFilter = `AND m.batch_id = $${params.length}`;
  }
  const r = await query<Record<string, string>>(
    `SELECT m.site_code,
            count(DISTINCT m.id)::int AS matters_total,
            count(DISTINCT m.id) FILTER (
              WHERE EXISTS (
                SELECT 1 FROM designated_sku_items p
                 WHERE p.matter_id = m.id AND p.status = 'pending'
              )
            )::int AS matters_pending,
            count(i.id) FILTER (WHERE i.status = 'pending')::int AS pending_items
       FROM designated_sku_matters m
       JOIN designated_sku_batches b ON b.id = m.batch_id
       LEFT JOIN designated_sku_items i ON i.matter_id = m.id
      WHERE ${MATTER_OPEN_SQL} ${batchFilter}
      GROUP BY m.site_code`,
    params,
  );
  const omMap = await getEffectiveOmBySite();
  const buckets = new Map<string, DesignatedSkuPendingOmRow>();
  for (const row of r.rows) {
    const om = omOf(omMap, String(row.site_code ?? ''));
    const bucket = buckets.get(om) ?? { om, stores_total: 0, stores_pending: 0, matters_pending: 0, pending_items: 0 };
    bucket.stores_total += 1;
    const mattersPending = Number(row.matters_pending ?? 0);
    if (mattersPending > 0) {
      bucket.stores_pending += 1;
      bucket.matters_pending += mattersPending;
      bucket.pending_items += Number(row.pending_items ?? 0);
    }
    buckets.set(om, bucket);
  }
  return [...buckets.values()]
    .filter((b) => b.stores_pending > 0)
    .sort((a, b) => b.stores_pending - a.stores_pending || b.pending_items - a.pending_items || a.om.localeCompare(b.om));
}

/** 某 OM 仍可回覆但未回覆的店舖／事項清單（下鑽用）；不帶 om 回全部 */
export async function listPendingStores(opts: { batchId?: string; om?: string } = {}): Promise<DesignatedSkuPendingStoreRow[]> {
  const params: unknown[] = [];
  let batchFilter = '';
  if (opts.batchId) {
    params.push(opts.batchId);
    batchFilter = `AND m.batch_id = $${params.length}`;
  }
  const r = await query<Record<string, string>>(
    `SELECT m.site_code, m.matter_code,
            COALESCE(s.shop, '') AS shop,
            b.batch_code, b.due_at,
            count(i.id)::int AS total_items,
            count(i.id) FILTER (WHERE i.status = 'pending')::int AS pending_items
       FROM designated_sku_matters m
       JOIN designated_sku_batches b ON b.id = m.batch_id
       LEFT JOIN stores s ON UPPER(s.site_code) = UPPER(m.site_code)
       LEFT JOIN designated_sku_items i ON i.matter_id = m.id
      WHERE ${MATTER_OPEN_SQL}
        AND EXISTS (
          SELECT 1 FROM designated_sku_items p
           WHERE p.matter_id = m.id AND p.status = 'pending'
        ) ${batchFilter}
      GROUP BY m.id, m.site_code, m.matter_code, s.shop, b.batch_code, b.due_at
      ORDER BY pending_items DESC, m.site_code`,
    params,
  );
  const omMap = await getEffectiveOmBySite();
  const wantOm = (opts.om || '').trim();
  const rows: DesignatedSkuPendingStoreRow[] = r.rows.map((row) => ({
    site_code: String(row.site_code ?? ''),
    shop: String(row.shop ?? ''),
    om: omOf(omMap, String(row.site_code ?? '')),
    matter_code: String(row.matter_code ?? ''),
    batch_code: String(row.batch_code ?? ''),
    due_at: row.due_at ? hkDateTime(row.due_at as unknown as string) : null,
    total_items: Number(row.total_items ?? 0),
    pending_items: Number(row.pending_items ?? 0),
  }));
  return wantOm ? rows.filter((row) => row.om === wantOm) : rows;
}

/** 店舖端：只回傳屬於該 Site Code 的事項（含批次資料、SKU 明細及年期） */
export async function listMyMatters(
  siteCode: string,
  opts: { status?: 'pending' | 'replied' } = {},
): Promise<DesignatedSkuMatter[]> {
  const r = await query(
    `${MATTER_SELECT} WHERE m.site_code = $1
      ORDER BY (
        SELECT count(*) FROM designated_sku_items i
         WHERE i.matter_id = m.id AND i.status = 'pending'
      ) > 0 DESC, b.created_at DESC, m.matter_code
      LIMIT 500`,
    [siteCode],
  );
  const matters = await attachItems(r.rows.map(mapMatterBase));
  if (opts.status) return matters.filter((m) => m.status === opts.status);
  return matters;
}

/** OM 版：一次取得多間店舖的指定 SKU 事項（site codes 由呼叫者按登入 OM 強制帶入）。 */
export async function listMattersForSites(
  siteCodes: string[],
  opts: { batchId?: string; status?: 'pending' | 'replied'; q?: string } = {},
): Promise<DesignatedSkuMatter[]> {
  if (!siteCodes.length) return [];
  const where = ['m.site_code = ANY($1::text[])'];
  const params: unknown[] = [siteCodes];
  if (opts.batchId) {
    params.push(opts.batchId);
    where.push(`m.batch_id = $${params.length}`);
  }
  const r = await query(
    `${MATTER_SELECT} WHERE ${where.join(' AND ')}
      ORDER BY (
        SELECT count(*) FROM designated_sku_items i
         WHERE i.matter_id = m.id AND i.status = 'pending'
      ) > 0 DESC, b.created_at DESC, m.site_code, m.matter_code
      LIMIT 2000`,
    params,
  );
  let matters = await attachItems(r.rows.map(mapMatterBase));
  if (opts.status) matters = matters.filter((m) => m.status === opts.status);
  const q = (opts.q ?? '').trim().toUpperCase();
  if (q) {
    matters = matters.filter((m) => {
      const skuText = (m.items || []).map((it) => `${it.sku} ${it.description || ''}`).join(' ');
      return `${m.matter_code} ${m.batch_code} ${m.subject} ${m.site_code} ${m.shop} ${skuText}`
        .toUpperCase()
        .includes(q);
    });
  }
  return matters;
}

export async function getMyMatter(siteCode: string, matterCode: string): Promise<DesignatedSkuMatter> {
  const r = await query(`${MATTER_SELECT} WHERE m.matter_code = $1`, [matterCode]);
  const row = r.rows[0];
  if (!row) throw new DesignatedSkuNotFoundError('找不到此事項，可能已被刪除');
  const base = mapMatterBase(row);
  // 店舖隔離：唔屬於你店舖嘅事項一律拒絕（不透露是否存在）
  if (base.site_code !== siteCode) {
    throw new DesignatedSkuForbiddenError('此事項不屬於你店舖，請以正確的 Site Code 登入');
  }
  const [matter] = await attachItems([base]);
  return matter!;
}

export interface MatterReplyItemInput {
  item_id: string;
  lines: Array<{ year_code?: unknown; qty?: unknown }>;
  note?: string;
  no_transfer?: boolean;
  /** 自定回覆欄位：{ f1: '3', f2: '門口' }（key 對應批次 reply_fields） */
  fields?: Record<string, unknown>;
}

export interface SubmitMatterReplyInput {
  siteCode: string;
  matterCode: string;
  items: MatterReplyItemInput[];
  repliedBy: string;
  repliedByUserId: string;
}

function normalizeLines(raw: Array<{ year_code?: unknown; qty?: unknown }>): DesignatedSkuReplyLine[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new DesignatedSkuError('請為每個 SKU 填寫至少一個年期及可調撥件數，或選取「無可調撥」');
  }
  if (raw.length > DESIGNATED_SKU_MAX_LINES) {
    throw new DesignatedSkuError(`每個 SKU 最多只可填寫 ${DESIGNATED_SKU_MAX_LINES} 個年期`);
  }
  const out: DesignatedSkuReplyLine[] = [];
  const seen = new Set<string>();
  for (const line of raw) {
    const year = normalizeYearCode(typeof line.year_code === 'string' ? line.year_code : String(line.year_code ?? ''));
    if (!year) {
      throw new DesignatedSkuError('貨品年期格式不正確，請填 4 位數字 MMYY（例：0827 = 2027 年 8 月）');
    }
    if (seen.has(year)) {
      throw new DesignatedSkuError(`貨品年期 ${year} 重複，請合併為一行`);
    }
    seen.add(year);
    const qty = Number(line.qty);
    if (!Number.isInteger(qty) || qty < 1) {
      throw new DesignatedSkuError(`年期 ${year} 的可調撥件數必須為 1 或以上的整數`);
    }
    if (qty > DESIGNATED_SKU_MAX_QTY) {
      throw new DesignatedSkuError(`年期 ${year} 的可調撥件數不可超過 ${DESIGNATED_SKU_MAX_QTY} 件`);
    }
    out.push({ year_code: year, qty });
  }
  out.sort((a, b) => a.year_code.localeCompare(b.year_code));
  return out;
}

interface NormalizedItemReply {
  itemId: string;
  lines: DesignatedSkuReplyLine[];
  total: number | null;
  note: string;
  noTransfer: boolean;
  values: Record<string, string>;
}

interface ReplyRules {
  mode: DesignatedSkuReplyMode;
  fields: DesignatedSkuReplyField[];
  /** 全店回覆一次：錯誤訊息用「本店回覆」，不顯示佔位 SKU */
  shopLevel: boolean;
}

function validateItemReplies(
  dbItems: Array<{ id: string; sku: string; stock_qty: number | null }>,
  submitted: MatterReplyItemInput[],
  rules: ReplyRules,
): NormalizedItemReply[] {
  const byId = new Map(dbItems.map((it) => [it.id, it]));
  if (submitted.length !== byId.size) {
    throw new DesignatedSkuError(
      rules.shopLevel ? '請填寫本店回覆後再提交' : '請為事項內每個 SKU 填寫回覆，或選取「無可調撥」',
    );
  }
  const seen = new Set<string>();
  const out: NormalizedItemReply[] = [];
  for (const input of submitted) {
    const item = byId.get(input.item_id);
    if (!item) throw new DesignatedSkuError('回覆資料與事項不符，請重新整理後再試');
    if (seen.has(input.item_id)) throw new DesignatedSkuError('同一項回覆只可提交一次');
    seen.add(input.item_id);

    const subject = rules.shopLevel ? '本店回覆' : `SKU ${item.sku}`;
    const noTransfer = rules.mode === 'custom' || rules.mode === 'safety' ? false : input.no_transfer === true;

    // 自定欄位：必填、數字格式、選項一律在 lib 驗證（錯誤轉為業務錯誤，回 400 而非 500）
    let values: Record<string, string>;
    try {
      values = normalizeReplyValues(input.fields, rules.fields, subject);
    } catch (err) {
      throw new DesignatedSkuError(err instanceof Error ? err.message : String(err));
    }

    // Safety 調整：同意／不同意 ＋（不同意時）原因或新 Safety 數字，不需要年期
    if (rules.mode === 'safety') {
      const decision = values.f1 ?? '';
      if (decision !== SAFETY_DECISION_AGREE && decision !== SAFETY_DECISION_DISAGREE) {
        throw new DesignatedSkuError(`${subject}：請選擇「${SAFETY_DECISION_AGREE}」或「${SAFETY_DECISION_DISAGREE}」`);
      }
      const reason = String(values.f2 ?? '').trim().slice(0, DESIGNATED_SKU_REPLY_TEXT_MAX);
      const newSafetyRaw = String(values.f3 ?? '').trim();
      if (newSafetyRaw && !/^\d+$/.test(newSafetyRaw)) {
        throw new DesignatedSkuError(`${subject}：「新 Safety」必須為 0 或以上的整數`);
      }
      if (newSafetyRaw && Number(newSafetyRaw) > 99999) {
        throw new DesignatedSkuError(`${subject}：「新 Safety」不可超過 99999`);
      }
      const outValues: Record<string, string> = { f1: decision };
      if (decision === SAFETY_DECISION_DISAGREE) {
        if (reason) outValues.f2 = reason;
        if (newSafetyRaw) outValues.f3 = String(Number(newSafetyRaw));
      }
      out.push({
        itemId: input.item_id,
        lines: [],
        total: null,
        note: String(input.note ?? '').slice(0, DESIGNATED_SKU_NOTE_MAX),
        noTransfer: false,
        values: outValues,
      });
      continue;
    }

    if (rules.mode === 'custom' && Object.keys(values).length === 0) {
      throw new DesignatedSkuError(`${subject}：請至少填寫一個回覆欄位`);
    }

    let lines: DesignatedSkuReplyLine[] = [];
    let total: number | null = null;
    if (rules.mode !== 'custom') {
      lines = noTransfer ? [] : normalizeLines(input.lines);
      total = lines.reduce((sum, line) => sum + line.qty, 0);
      const stock = item.stock_qty === null || item.stock_qty === undefined ? null : Number(item.stock_qty);
      if (!noTransfer && stock !== null && total > stock) {
        throw new DesignatedSkuError(`SKU ${item.sku} 的可調撥件數合計 ${total} 件，不可多於存貨 ${stock} 件`);
      }
    }

    const note = String(input.note ?? '').slice(0, DESIGNATED_SKU_NOTE_MAX);
    out.push({ itemId: input.item_id, lines, total, note, noTransfer, values });
  }
  return out;
}

async function replaceLines(client: PoolClient, itemId: string, lines: DesignatedSkuReplyLine[]): Promise<void> {
  await client.query('DELETE FROM designated_sku_reply_lines WHERE item_id = $1', [itemId]);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    await client.query(
      `INSERT INTO designated_sku_reply_lines (item_id, year_code, qty, sort_order)
       VALUES ($1, $2, $3, $4)`,
      [itemId, line.year_code, line.qty, i],
    );
  }
}

export async function submitMatterReply(input: SubmitMatterReplyInput): Promise<DesignatedSkuMatter> {
  await withTransaction(async (client) => {
    const lookup = await client.query<{ id: string; batch_id: string }>(
      `SELECT id, batch_id FROM designated_sku_matters WHERE matter_code = $1`,
      [input.matterCode],
    );
    const matterRef = lookup.rows[0];
    if (!matterRef) throw new DesignatedSkuNotFoundError('找不到此事項，可能已被刪除');

    // Deterministic lock order: batches -> matters -> items (matches updateItem)
    await client.query('SELECT 1 FROM designated_sku_batches WHERE id = $1 FOR UPDATE', [matterRef.batch_id]);

    const r = await client.query<{
      id: string;
      site_code: string;
      closed_at: string | null;
      due_at: string | null;
      overdue: boolean;
      reply_mode: string;
      reply_scope: string;
      reply_fields: unknown;
    }>(
      `SELECT m.id, m.site_code, b.closed_at, b.due_at, b.reply_mode, b.reply_scope, b.reply_fields,
              (b.due_at IS NOT NULL AND b.due_at <= now()) AS overdue
         FROM designated_sku_matters m
         JOIN designated_sku_batches b ON b.id = m.batch_id
        WHERE m.id = $1
        FOR UPDATE OF m`,
      [matterRef.id],
    );
    const matter = r.rows[0];
    if (!matter) throw new DesignatedSkuNotFoundError('找不到此事項，可能已被刪除');
    if (matter.site_code !== input.siteCode) {
      throw new DesignatedSkuForbiddenError('此事項不屬於你店舖，請以正確的 Site Code 登入');
    }
    if (matter.closed_at) {
      throw new DesignatedSkuClosedError('此事項已截止，只供查閱，不能再提交回覆');
    }
    if (matter.overdue) {
      throw new DesignatedSkuClosedError(
        `此事項已過截止時間（${hkDateTime(matter.due_at)}），不能再提交回覆；如需補交請聯絡 RP Team`,
      );
    }

    const itemRows = await client.query<{ id: string; sku: string; stock_qty: number | null; status: string }>(
      `SELECT id, sku, stock_qty, status FROM designated_sku_items
        WHERE matter_id = $1 FOR UPDATE`,
      [matter.id],
    );
    const replies = validateItemReplies(itemRows.rows, input.items, {
      mode: normalizeReplyMode(matter.reply_mode),
      fields: normalizeReplyFields(matter.reply_fields),
      shopLevel: matter.reply_scope === 'matter',
    });

    for (const reply of replies) {
      await replaceLines(client, reply.itemId, reply.lines);
      await client.query(
        `UPDATE designated_sku_items
            SET status = 'replied',
                no_transfer = $2,
                reply_note = $3,
                reply_total = $4,
                reply_line_count = $5,
                reply_values = $8::jsonb,
                replied_at = now(),
                replied_by = $6,
                replied_by_user_id = $7,
                reply_count = reply_count + 1,
                -- 店舖重新提交後，現行內容已非管理員版本
                admin_edited_at = NULL,
                admin_edited_by = '',
                updated_at = now()
          WHERE id = $1`,
        [
          reply.itemId,
          reply.noTransfer,
          reply.note,
          reply.total,
          reply.lines.length,
          input.repliedBy,
          input.repliedByUserId,
          JSON.stringify(reply.values),
        ],
      );
    }
  });

  return getMyMatter(input.siteCode, input.matterCode);
}

export interface AdminMatterReplyInput {
  batchId: string;
  matterId: string;
  items: MatterReplyItemInput[];
  actor: string;
}

/**
 * 管理員代店舖輸入／修改事項回覆。
 *
 * - 未回覆的 SKU：代填後 replied_by 記為「管理員代填（帳號）」、reply_count = 1
 * - 已回覆的 SKU：保留店舖原本的 replied_by、replied_at 及 reply_count
 * - 批次已封存亦可修改；每次修改更新 admin_edited_at / admin_edited_by
 */
export async function adminSubmitMatterReply(
  input: AdminMatterReplyInput,
): Promise<{ matter: DesignatedSkuMatter; entered: boolean }> {
  const entered = await withTransaction(async (client) => {
    // Deterministic lock order: batches -> matters -> items (matches submitMatterReply / updateItem)
    await client.query('SELECT 1 FROM designated_sku_batches WHERE id = $1 FOR UPDATE', [input.batchId]);
    const m = await client.query<{
      id: string;
      reply_mode: string;
      reply_scope: string;
      reply_fields: unknown;
    }>(
      `SELECT m.id, b.reply_mode, b.reply_scope, b.reply_fields
         FROM designated_sku_matters m
         JOIN designated_sku_batches b ON b.id = m.batch_id
        WHERE m.id = $1 AND m.batch_id = $2
        FOR UPDATE OF m`,
      [input.matterId, input.batchId],
    );
    if (!m.rows[0]) throw new DesignatedSkuNotFoundError('找不到此事項，可能已被刪除');
    const matterRow = m.rows[0];

    const itemRows = await client.query<{ id: string; sku: string; stock_qty: number | null; status: string }>(
      `SELECT id, sku, stock_qty, status FROM designated_sku_items
        WHERE matter_id = $1 FOR UPDATE`,
      [input.matterId],
    );
    const replies = validateItemReplies(itemRows.rows, input.items, {
      mode: normalizeReplyMode(matterRow.reply_mode),
      fields: normalizeReplyFields(matterRow.reply_fields),
      shopLevel: matterRow.reply_scope === 'matter',
    });
    const statusById = new Map(itemRows.rows.map((row) => [row.id, row.status]));
    let anyPending = false;

    for (const reply of replies) {
      const wasPending = statusById.get(reply.itemId) !== 'replied';
      if (wasPending) anyPending = true;
      await replaceLines(client, reply.itemId, reply.lines);
      await client.query(
        `UPDATE designated_sku_items
            SET status = 'replied',
                no_transfer = $2,
                reply_note = $3,
                reply_total = $4,
                reply_line_count = $5,
                reply_values = $8::jsonb,
                replied_at = CASE WHEN status = 'pending' THEN now() ELSE replied_at END,
                replied_by = CASE WHEN status = 'pending' THEN $6 ELSE replied_by END,
                reply_count = CASE WHEN status = 'pending' THEN 1 ELSE reply_count END,
                admin_edited_at = now(),
                admin_edited_by = $7,
                updated_at = now()
          WHERE id = $1`,
        [
          reply.itemId,
          reply.noTransfer,
          reply.note,
          reply.total,
          reply.lines.length,
          `管理員代填（${input.actor}）`,
          input.actor,
          JSON.stringify(reply.values),
        ],
      );
    }
    return anyPending;
  });

  return { matter: await getMatterById(input.batchId, input.matterId), entered };
}

export async function deleteBatch(batchId: string): Promise<{ batchCode: string; matterCount: number } | null> {
  const info = await query<{ batch_code: string; matter_count: string }>(
    `SELECT b.batch_code,
            (SELECT count(*)::text FROM designated_sku_matters m WHERE m.batch_id = b.id) AS matter_count
       FROM designated_sku_batches b WHERE b.id = $1`,
    [batchId],
  );
  const row = info.rows[0];
  if (!row) return null;
  await query('DELETE FROM designated_sku_batches WHERE id = $1', [batchId]);
  return { batchCode: row.batch_code, matterCount: Number(row.matter_count ?? 0) };
}

export async function deleteMatter(
  batchId: string,
  matterId: string,
): Promise<{ matterCode: string; siteCode: string; itemCount: number } | null> {
  const info = await query<{ matter_code: string; site_code: string; item_count: string }>(
    `SELECT m.matter_code, m.site_code,
            (SELECT count(*)::text FROM designated_sku_items i WHERE i.matter_id = m.id) AS item_count
       FROM designated_sku_matters m
      WHERE m.id = $1 AND m.batch_id = $2`,
    [matterId, batchId],
  );
  const row = info.rows[0];
  if (!row) return null;
  await query('DELETE FROM designated_sku_matters WHERE id = $1 AND batch_id = $2', [matterId, batchId]);
  // 同步批次行數／店數，避免後台統計與實際不符
  await query(
    `UPDATE designated_sku_batches b
        SET row_count = (
              SELECT count(*) FROM designated_sku_items i
               JOIN designated_sku_matters m ON m.id = i.matter_id
              WHERE m.batch_id = b.id
            ),
            store_count = (SELECT count(*) FROM designated_sku_matters m WHERE m.batch_id = b.id)
      WHERE b.id = $1`,
    [batchId],
  );
  return { matterCode: row.matter_code, siteCode: row.site_code, itemCount: Number(row.item_count ?? 0) };
}

export async function closeBatch(
  batchId: string,
  actor: string,
): Promise<{ batchCode: string; wasOpen: boolean } | null> {
  const r = await query<{ batch_code: string; was_open: boolean }>(
    `UPDATE designated_sku_batches
        SET closed_at = now(), closed_by = $2, close_reason = 'manual'
      WHERE id = $1 AND closed_at IS NULL
      RETURNING batch_code, true AS was_open`,
    [batchId, actor],
  );
  const row = r.rows[0];
  if (row) return { batchCode: row.batch_code, wasOpen: true };
  const existing = await query<{ batch_code: string }>(
    'SELECT batch_code FROM designated_sku_batches WHERE id = $1',
    [batchId],
  );
  return existing.rows[0] ? { batchCode: existing.rows[0].batch_code, wasOpen: false } : null;
}

export async function reopenBatch(
  batchId: string,
  actor: string,
): Promise<{ batchCode: string; wasOpen: boolean; dueAtPassed: boolean } | null> {
  const r = await query<{ batch_code: string; due_at: string | null }>(
    `UPDATE designated_sku_batches
        SET closed_at = NULL, closed_by = $2, close_reason = ''
      WHERE id = $1 AND closed_at IS NOT NULL
      RETURNING batch_code, due_at`,
    [batchId, actor],
  );
  const updated = r.rows[0];
  if (updated) {
    return {
      batchCode: updated.batch_code,
      wasOpen: false,
      // 已重開但仍然過期 → 前台即時判斷為截止，需要同時延長期限
      dueAtPassed: isPast(updated.due_at),
    };
  }
  const existing = await query<{ batch_code: string; due_at: string | null }>(
    'SELECT batch_code, due_at FROM designated_sku_batches WHERE id = $1',
    [batchId],
  );
  const row = existing.rows[0];
  return row ? { batchCode: row.batch_code, wasOpen: true, dueAtPassed: isPast(row.due_at) } : null;
}

/** 重算批次的 SKU 行數及店數（加入／移除 SKU 後必須同步） */
async function bumpBatchCounts(client: PoolClient, batchId: string): Promise<void> {
  await client.query(
    `UPDATE designated_sku_batches b
        SET row_count = (
              SELECT count(*) FROM designated_sku_items i
               JOIN designated_sku_matters m ON m.id = i.matter_id
              WHERE m.batch_id = b.id
            ),
            store_count = (SELECT count(*) FROM designated_sku_matters m WHERE m.batch_id = b.id)
      WHERE b.id = $1`,
    [batchId],
  );
}

/**
 * 取得（或建立）某店舖在此批次的事項。
 * 新事項編號 = 批次內現有最大序號 + 1；中間被刪除的編號不會重用，
 * 避免舊 link／舊匯出對到另一個事項。
 */
async function ensureMatter(
  client: PoolClient,
  batchId: string,
  siteCode: string,
): Promise<{ id: string; matterCode: string; created: boolean }> {
  const existing = await client.query<{ id: string; matter_code: string }>(
    'SELECT id, matter_code FROM designated_sku_matters WHERE batch_id = $1 AND site_code = $2 FOR UPDATE',
    [batchId, siteCode],
  );
  const found = existing.rows[0];
  if (found) return { id: found.id, matterCode: found.matter_code, created: false };

  const batch = await client.query<{ batch_code: string }>(
    'SELECT batch_code FROM designated_sku_batches WHERE id = $1 FOR UPDATE',
    [batchId],
  );
  const batchCode = batch.rows[0]?.batch_code;
  if (!batchCode) throw new DesignatedSkuNotFoundError('找不到批次，可能已被刪除');

  const maxSeq = await client.query<{ max: number | null }>(
    `SELECT max(NULLIF(regexp_replace(matter_code, '^.*-', ''), '')::int) AS max
       FROM designated_sku_matters WHERE batch_id = $1`,
    [batchId],
  );
  const seq = Number(maxSeq.rows[0]?.max ?? 0) + 1;
  const matterCode = `${batchCode}-${String(seq).padStart(2, '0')}`;
  const ins = await client.query<{ id: string }>(
    'INSERT INTO designated_sku_matters (batch_id, matter_code, site_code) VALUES ($1, $2, $3) RETURNING id',
    [batchId, matterCode, siteCode],
  );
  return { id: ins.rows[0]!.id, matterCode, created: true };
}

export interface AddDesignatedSkuItemInput {
  batchId: string;
  siteCode: string;
  sku: string;
  hierarchy?: string;
  description?: string;
  stockQty?: number | null;
}

/** 在既有批次補加一個 SKU（該店舖未有事項時自動建立） */
export async function addItem(
  input: AddDesignatedSkuItemInput,
): Promise<{ itemId: string; matterId: string; matterCode: string; matterCreated: boolean }> {
  return withTransaction(async (client) => {
    const batch = await client.query<{ closed_at: string | null; reply_scope: string }>(
      'SELECT closed_at, reply_scope FROM designated_sku_batches WHERE id = $1 FOR UPDATE',
      [input.batchId],
    );
    const batchRow = batch.rows[0];
    if (!batchRow) throw new DesignatedSkuNotFoundError('找不到批次，可能已被刪除');
    if (batchRow.closed_at) {
      throw new DesignatedSkuError('批次已封存，請先「重開」再加入 SKU');
    }
    if (batchRow.reply_scope === 'matter') {
      throw new DesignatedSkuError('此批次為「全店回覆一次」，不可加入個別 SKU；如要逐個 SKU 回覆，請另建批次');
    }

    const site = await client.query<{ site_code: string }>('SELECT site_code FROM stores WHERE site_code = $1', [
      input.siteCode,
    ]);
    if (!site.rows[0]) throw new DesignatedSkuError(`店舖 ${input.siteCode} 不存在於門店主檔`);

    const dup = await client.query(
      'SELECT 1 FROM designated_sku_items WHERE batch_id = $1 AND site_code = $2 AND sku = $3',
      [input.batchId, input.siteCode, input.sku],
    );
    if (dup.rows[0]) {
      throw new DesignatedSkuError(`店舖 ${input.siteCode} 在此批次已有 SKU ${input.sku}`);
    }

    const matter = await ensureMatter(client, input.batchId, input.siteCode);
    const ins = await client.query<{ id: string }>(
      `INSERT INTO designated_sku_items
         (batch_id, matter_id, site_code, sku, product_hierarchy, description, stock_qty, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb)
       RETURNING id`,
      [
        input.batchId,
        matter.id,
        input.siteCode,
        input.sku,
        input.hierarchy ?? '',
        input.description ?? '',
        input.stockQty ?? null,
      ],
    );
    await bumpBatchCounts(client, input.batchId);
    return {
      itemId: ins.rows[0]!.id,
      matterId: matter.id,
      matterCode: matter.matterCode,
      matterCreated: matter.created,
    };
  });
}

export interface UpdateDesignatedSkuItemInput {
  batchId: string;
  itemId: string;
  /** 有提供才更新；設為 null 代表清除存貨（不當 0） */
  siteCode?: string;
  sku?: string;
  hierarchy?: string;
  description?: string;
  stockQty?: number | null;
}

/**
 * 修改單一 SKU 的店舖、編號、描述或存貨。
 *
 * 存貨是店舖回覆的上限，所以**新存貨不可低於已回覆合計**（否則資料自相矛盾），
 * 要改就先更正回覆。改店舖會把 SKU 搬到該店的事項（必要時新建）。
 */
export async function updateItem(input: UpdateDesignatedSkuItemInput): Promise<{
  itemId: string;
  matterId: string;
  matterCode: string;
  moved: boolean;
}> {
  return withTransaction(async (client) => {
    // Deterministic lock order: batches -> matters -> items (matches submitMatterReply)
    const batch = await client.query<{ closed_at: string | null; reply_scope: string; reply_mode: string }>(
      'SELECT closed_at, reply_scope, reply_mode FROM designated_sku_batches WHERE id = $1 FOR UPDATE',
      [input.batchId],
    );
    const batchRow = batch.rows[0];
    if (!batchRow) throw new DesignatedSkuNotFoundError('找不到批次，可能已被刪除');
    if (batchRow.closed_at) throw new DesignatedSkuError('批次已封存，請先「重開」再修改');
    if (batchRow.reply_scope === 'matter') {
      throw new DesignatedSkuError('此批次為「全店回覆一次」，沒有個別 SKU 可修改');
    }

    const itemRes = await client.query<{
      id: string;
      matter_id: string;
      site_code: string;
      sku: string;
      stock_qty: number | null;
      status: string;
      reply_total: number | null;
      matter_code: string;
    }>(
      `SELECT i.id, i.matter_id, i.site_code, i.sku, i.stock_qty, i.status, i.reply_total, m.matter_code
         FROM designated_sku_items i
         JOIN designated_sku_matters m ON m.id = i.matter_id
        WHERE i.id = $1 AND i.batch_id = $2
        FOR UPDATE OF i`,
      [input.itemId, input.batchId],
    );
    const item = itemRes.rows[0];
    if (!item) throw new DesignatedSkuNotFoundError('找不到此 SKU，可能已被刪除');

    const nextStock = input.stockQty === undefined ? item.stock_qty : input.stockQty;
    if (nextStock !== null && nextStock !== undefined && item.status === 'replied') {
      const replied = Number(item.reply_total ?? 0);
      if (replied > Number(nextStock)) {
        throw new DesignatedSkuError(
          `SKU ${item.sku} 已回覆 ${replied} 件，新存貨不可少於 ${replied} 件；請先更正回覆`,
        );
      }
    }

    const nextSite = input.siteCode === undefined ? item.site_code : input.siteCode;
    const nextSku = input.sku === undefined ? item.sku : input.sku;
    const moved = nextSite !== item.site_code;
    if (moved || nextSku !== item.sku) {
      const dup = await client.query(
        'SELECT 1 FROM designated_sku_items WHERE batch_id = $1 AND site_code = $2 AND sku = $3 AND id <> $4',
        [input.batchId, nextSite, nextSku, input.itemId],
      );
      if (dup.rows[0]) {
        throw new DesignatedSkuError(`店舖 ${nextSite} 在此批次已有 SKU ${nextSku}`);
      }
    }

    let matterId = item.matter_id;
    let matterCode = item.matter_code;
    if (moved) {
      const site = await client.query<{ site_code: string }>('SELECT site_code FROM stores WHERE site_code = $1', [
        nextSite,
      ]);
      if (!site.rows[0]) throw new DesignatedSkuError(`店舖 ${nextSite} 不存在於門店主檔`);
      const matter = await ensureMatter(client, input.batchId, nextSite);
      matterId = matter.id;
      matterCode = matter.matterCode;
    }

    const safetyPatch: Record<string, string> = {};
    if (batchRow.reply_mode === 'safety') {
      if (input.description !== undefined && input.description !== null) {
        safetyPatch['Safety:SKU Desc'] = input.description;
      }
      if (input.stockQty !== undefined) {
        safetyPatch['Safety:Shop Stock Qty (CM)'] = input.stockQty === null ? '' : String(input.stockQty);
      }
    }
    const hasSafetyPatch = Object.keys(safetyPatch).length > 0;
    await client.query(
      `UPDATE designated_sku_items
          SET matter_id = $2,
              site_code = $3,
              sku = $4,
              product_hierarchy = COALESCE($5, product_hierarchy),
              description = COALESCE($6, description),
              stock_qty = $7,
              payload = CASE WHEN $8::boolean THEN COALESCE(payload, '{}'::jsonb) || $9::jsonb ELSE payload END,
              updated_at = now()
        WHERE id = $1`,
      [
        input.itemId,
        matterId,
        nextSite,
        nextSku,
        input.hierarchy ?? null,
        input.description ?? null,
        nextStock ?? null,
        hasSafetyPatch,
        JSON.stringify(safetyPatch),
      ],
    );

    if (moved) {
      // 舊事項若已無 SKU，連同事項一併刪除，避免出現空卡
      const left = await client.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM designated_sku_items WHERE matter_id = $1',
        [item.matter_id],
      );
      if (Number(left.rows[0]?.count ?? 0) === 0) {
        await client.query('DELETE FROM designated_sku_matters WHERE id = $1', [item.matter_id]);
      }
      await bumpBatchCounts(client, input.batchId);
    }

    return { itemId: input.itemId, matterId, matterCode, moved };
  });
}

/** 刪除單一 SKU；若該事項已無其他 SKU，連事項一併刪除 */
export async function deleteItem(input: {
  batchId: string;
  itemId: string;
}): Promise<{ matterCode: string; siteCode: string; sku: string; matterDeleted: boolean } | null> {
  return withTransaction(async (client) => {
    // Deterministic lock order: batches -> matters -> items (matches submitMatterReply / updateItem)
    await client.query('SELECT 1 FROM designated_sku_batches WHERE id = $1 FOR UPDATE', [input.batchId]);
    const itemRes = await client.query<{ id: string; matter_id: string; site_code: string; sku: string; matter_code: string }>(
      `SELECT i.id, i.matter_id, i.site_code, i.sku, m.matter_code
         FROM designated_sku_items i
         JOIN designated_sku_matters m ON m.id = i.matter_id
        WHERE i.id = $1 AND i.batch_id = $2
        FOR UPDATE OF i`,
      [input.itemId, input.batchId],
    );
    const item = itemRes.rows[0];
    if (!item) return null;

    await client.query('DELETE FROM designated_sku_items WHERE id = $1', [input.itemId]);
    const left = await client.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM designated_sku_items WHERE matter_id = $1',
      [item.matter_id],
    );
    const matterDeleted = Number(left.rows[0]?.count ?? 0) === 0;
    if (matterDeleted) {
      await client.query('DELETE FROM designated_sku_matters WHERE id = $1', [item.matter_id]);
    }
    await bumpBatchCounts(client, input.batchId);
    return { matterCode: item.matter_code, siteCode: item.site_code, sku: item.sku, matterDeleted };
  });
}

export interface UpdateDesignatedSkuBatchInput {
  batchId: string;
  subject?: string;
  matterType?: string;
  instructions?: string;
  /** null = 清除截止時間；undefined = 不改 */
  dueAt?: string | null;
  reference?: string;
  note?: string;
}

/** 修改批次資料（主題、說明、截止時間…），主要用於延長截止或更正資料 */
export async function updateBatch(input: UpdateDesignatedSkuBatchInput): Promise<DesignatedSkuBatchRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [input.batchId];
  const push = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };
  if (input.subject !== undefined) push('subject', input.subject);
  if (input.matterType !== undefined) push('matter_type', input.matterType);
  if (input.instructions !== undefined) push('instructions', input.instructions);
  if (input.dueAt !== undefined) push('due_at', input.dueAt);
  if (input.reference !== undefined) push('reference', input.reference);
  if (input.note !== undefined) push('note', input.note);
  if (!sets.length) return getBatch(input.batchId);
  await query(`UPDATE designated_sku_batches SET ${sets.join(', ')} WHERE id = $1`, params);
  return getBatch(input.batchId);
}

export interface UpdateReplyFieldsInput {
  batchId: string;
  /** 完整欄位陣列（現有欄位要帶回原本的 key，改名才會對得上舊回覆） */
  fields: unknown;
  mode?: DesignatedSkuReplyMode;
}

/**
 * 更新批次的自定回覆欄位定義。
 * - 上限 10 個；套用層級（item / matter）建立後不可改
 * - 已有回覆值的欄位不可刪除，但可改名、改類型、改必填
 */
export async function updateReplyFields(input: UpdateReplyFieldsInput): Promise<DesignatedSkuBatchRow | null> {
  const rawCount = Array.isArray(input.fields) ? input.fields.length : 0;
  if (rawCount > DESIGNATED_SKU_MAX_REPLY_FIELDS) {
    throw new DesignatedSkuError(`最多只可設定 ${DESIGNATED_SKU_MAX_REPLY_FIELDS} 個回覆欄位`);
  }
  const fields = normalizeReplyFields(input.fields);
  if (rawCount > 0 && fields.length === 0) {
    throw new DesignatedSkuError('回覆欄位不可全部留空');
  }

  const batch = await getBatch(input.batchId);
  if (!batch) return null;

  if (batch.reply_mode === 'safety' || input.mode === 'safety') {
    throw new DesignatedSkuError(
      'Safety 調整批次的三個回覆欄位（回覆／不同意原因／店舖建議 Safety）由系統固定，不可修改或轉換模式',
    );
  }

  const nextMode = input.mode ?? batch.reply_mode;
  if (batch.reply_scope === 'matter' && nextMode !== 'custom') {
    throw new DesignatedSkuError('「全店回覆一次」批次只支援「純自定欄位」模式');
  }

  // 只有「轉為純自定欄位（custom）」會令店舖已填的年期／件數消失：
  // 店舖下次儲存時前端會送空 lines，submitMatterReply 的 replaceLines() 直接 DELETE，
  // reply_total 變 NULL，而審計只記新值 —— 事後追唔返。
  // 所以只擋這一個方向：
  //   * stock_year → mixed 是最常見的「加一個自定欄位」，不刪任何資料，必須繼續可用；
  //   * custom → stock_year / mixed 只是暫時不顯示自定欄位值（仍在 DB），亦可放行。
  if (nextMode === 'custom' && batch.reply_mode !== 'custom') {
    const replied = await query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM designated_sku_items i
         JOIN designated_sku_matters m ON m.id = i.matter_id
        WHERE m.batch_id = $1
          AND (i.status = 'replied'
               OR i.reply_line_count > 0
               OR i.reply_total IS NOT NULL
               OR i.reply_values <> '{}'::jsonb)`,
      [input.batchId],
    );
    const repliedCount = Number(replied.rows[0]?.count ?? 0);
    if (repliedCount > 0) {
      throw new DesignatedSkuError(
        `此批次已有 ${repliedCount} 個 SKU 回覆，不可改為「純自定欄位」模式（會清空已填的年期／件數或「無可調撥」記錄）。`
          + '如要加入自定欄位，請選「年期＋自定欄位」；此批次的回覆會保持不變。',
      );
    }
  }
  if (nextMode === 'custom' && fields.length === 0) {
    throw new DesignatedSkuError('「純自定欄位」模式至少需要一個回覆欄位');
  }

  const nextKeys = new Set(fields.map((f) => f.key));
  const removed = batch.reply_fields.filter((f) => !nextKeys.has(f.key));
  if (removed.length) {
    const used = await query<{ key: string }>(
      `SELECT DISTINCT e.key
         FROM designated_sku_items i
         JOIN designated_sku_matters m ON m.id = i.matter_id
         CROSS JOIN LATERAL jsonb_each_text(i.reply_values) AS e(key, value)
        WHERE m.batch_id = $1 AND btrim(e.value) <> ''`,
      [input.batchId],
    );
    const usedKeys = new Set(used.rows.map((r) => r.key));
    const blocked = removed.filter((f) => usedKeys.has(f.key));
    if (blocked.length) {
      throw new DesignatedSkuError(
        `欄位「${blocked.map((f) => f.label).join('、')}」已有店舖回覆，不可刪除；如不再使用，可改名或改為選填`,
      );
    }
  }

  await query(
    `UPDATE designated_sku_batches SET reply_fields = $2::jsonb, reply_mode = $3 WHERE id = $1`,
    [input.batchId, JSON.stringify(fields), nextMode],
  );
  return getBatch(input.batchId);
}

/** 店舖端首頁提示用：待回覆事項數（只要事項內仍有 SKU 未回覆即計） */
export async function countPendingMatters(siteCode: string): Promise<number> {
  const r = await query<{ count: string }>(
    `SELECT count(*)::text AS count FROM (
       SELECT m.id
         FROM designated_sku_matters m
         JOIN designated_sku_batches b ON b.id = m.batch_id
         JOIN designated_sku_items i ON i.matter_id = m.id
        WHERE m.site_code = $1
          AND b.closed_at IS NULL
          AND (b.due_at IS NULL OR b.due_at > now())
        GROUP BY m.id
       HAVING count(*) FILTER (WHERE i.status = 'pending') > 0
     ) x`,
    [siteCode],
  );
  return Number(r.rows[0]?.count ?? 0);
}
