import { describe, expect, it, beforeAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import ExcelJS from 'exceljs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listMigrationFiles } from './migrateTest.js';
import { setPoolForTesting } from '../src/db/pool.js';
import { replaceStores } from '../src/services/stores.js';
import {
  createBatch as createZeroSalesBatch,
  getZeroSalesNoReplyByStore,
  filterZeroSalesNoReplyRows,
} from '../src/services/zeroSales.js';
import { buildZeroSalesNoReplyExportBuffer } from '../src/lib/zeroSales.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let db: PGlite;
let w40Id = '';
let w41Id = '';
let w42Id = '';
let w43Id = '';

interface SeedRow { siteCode: string; sku: string; shop?: string; om?: string }

async function seedBatch(
  weekLabel: string,
  rows: SeedRow[],
  opts: { replyRequired?: boolean } = {},
): Promise<string> {
  const res = await createZeroSalesBatch({
    weekLabel,
    note: 'no-reply-store test',
    rows: rows.map((r) => ({
      siteCode: r.siteCode,
      sku: r.sku,
      data: { 'Shop Name': r.shop ?? '', OM: r.om ?? '' },
    })),
    contentHash: `hash-${weekLabel}-${Date.now()}-${Math.random()}`,
    createdBy: 'test',
    autoFillRepeats: false,
    ...opts,
  });
  return res.batchId;
}

/** 直接改最終狀態（模擬店舖提交／管理員代填；不受封存限制） */
async function markReplied(batchId: string, siteCode: string, skus: string[]): Promise<void> {
  await db.query(
    `UPDATE zero_sales_items
        SET status = 'replied', reason_code = 'other', reason_label = '其他', reply_count = 1
      WHERE batch_id = $1 AND site_code = $2 AND sku = ANY($3::text[])`,
    [batchId, siteCode, skus],
  );
}

beforeAll(async () => {
  db = new PGlite();
  setPoolForTesting({
    query: async (text: string, params?: unknown[]) => db.query(text, params ?? []),
    connect: async () => ({
      query: async (text: string, params?: unknown[]) => db.query(text, params ?? []),
      release: () => {},
    }),
  } as never);

  const migrationFiles = await listMigrationFiles();
  for (const file of migrationFiles) {
    let sql = await readFile(path.join(__dirname, '..', 'src', 'db', 'migrations', file), 'utf8');
    sql = sql.replace(/CREATE EXTENSION IF NOT EXISTS pgcrypto;\s*/g, '');
    await db.exec(sql);
  }

  await replaceStores([
    { site_code: 'HA01', shop: '尖沙咀', regional: 'HK', class1: 'A', class2: 'A1', size: 'L', om: 'Ivy', type: 'T' },
    { site_code: 'HA02', shop: '旺角', regional: 'HK', class1: 'B', class2: 'B1', size: 'M', om: 'Ivy', type: 'T' },
    { site_code: 'HA03', shop: '銅鑼灣', regional: 'HK', class1: 'B', class2: 'B2', size: 'M', om: 'Ken', type: 'T' },
  ]);

  // W40：HA01 全回覆；HA02 只回 B1（部分沒回覆）
  w40Id = await seedBatch('2026-W40', [
    { siteCode: 'HA01', sku: 'A1', shop: '尖沙咀', om: 'Ivy' },
    { siteCode: 'HA01', sku: 'A2', shop: '尖沙咀', om: 'Ivy' },
    { siteCode: 'HA02', sku: 'B1', shop: '旺角', om: 'Ivy' },
    { siteCode: 'HA02', sku: 'B2', shop: '旺角', om: 'Ivy' },
  ]);
  await markReplied(w40Id, 'HA01', ['A1', 'A2']);
  await markReplied(w40Id, 'HA02', ['B1']);

  // W41：HA01 完全沒回覆；HA02 全回覆；HA03 完全沒回覆（新店第一次上榜）
  w41Id = await seedBatch('2026-W41', [
    { siteCode: 'HA01', sku: 'A1', shop: '尖沙咀', om: 'Ivy' },
    { siteCode: 'HA02', sku: 'B1', shop: '旺角', om: 'Ivy' },
    { siteCode: 'HA03', sku: 'C1', shop: '銅鑼灣', om: 'Ken' },
  ]);
  await markReplied(w41Id, 'HA02', ['B1']);

  // W42：本週無須回覆（照樣派發，但不可回覆、不計次數）
  w42Id = await seedBatch('2026-W42', [
    { siteCode: 'HA01', sku: 'A1', shop: '尖沙咀', om: 'Ivy' },
    { siteCode: 'HA02', sku: 'B1', shop: '旺角', om: 'Ivy' },
  ], { replyRequired: false });

  // W43：最新一週，仍未封存（不計次數，只計「本週待回覆」）
  w43Id = await seedBatch('2026-W43', [
    { siteCode: 'HA01', sku: 'A1', shop: '尖沙咀', om: 'Ivy' },
    { siteCode: 'HA02', sku: 'B1', shop: '旺角', om: 'Ivy' },
    { siteCode: 'HA02', sku: 'B2', shop: '旺角', om: 'Ivy' },
    { siteCode: 'HA03', sku: 'C1', shop: '銅鑼灣', om: 'Ken' },
  ]);
  await markReplied(w43Id, 'HA02', ['B1']);

  // 明確時間次序（同一秒建立的批次 uuid 次序隨機，會令「最新一週」不穩定）
  const stamps: Array<[string, string]> = [
    [w40Id, '2026-09-28T02:00:00Z'],
    [w41Id, '2026-10-05T02:00:00Z'],
    [w42Id, '2026-10-12T02:00:00Z'],
    [w43Id, '2026-10-19T02:00:00Z'],
  ];
  for (const [id, ts] of stamps) {
    await db.query('UPDATE zero_sales_batches SET created_at = $2 WHERE id = $1', [id, ts]);
  }
});

describe('各店沒回覆次數（全歷史）', () => {
  it('只計已封存且需要回覆的週次，並分開完全／部分沒回覆', async () => {
    const report = await getZeroSalesNoReplyByStore();
    expect(report.first_week).toBe('2026-W40');
    expect(report.last_week).toBe('2026-W43');
    expect(report.batches_total).toBe(4);
    expect(report.batches_required).toBe(3);
    expect(report.batches_no_reply).toBe(1);
    expect(report.store_count).toBe(3);
    expect(report.missed_total).toBe(3);
    expect(report.missed_full_total).toBe(2);

    const ha01 = report.stores.find((s) => s.site_code === 'HA01')!;
    expect(ha01.required_weeks).toBe(2); // W40 + W41（W42 無須回覆、W43 未封存）
    expect(ha01.missed_weeks).toBe(1); // W41 完全沒回覆
    expect(ha01.missed_full_weeks).toBe(1);
    expect(ha01.missed_partial_weeks).toBe(0);
    expect(ha01.replied_weeks).toBe(1);
    expect(ha01.items_required).toBe(3); // W40 2 + W41 1
    expect(ha01.items_missed).toBe(1);
    expect(ha01.reply_rate).toBeCloseTo(2 / 3, 5);
    expect(ha01.streak).toBe(1);
    expect(ha01.last_missed_week).toBe('2026-W41');
    expect(ha01.last_missed_date).toBe('2026-10-05');
    expect(ha01.latest_result).toBe('missed');
    expect(ha01.open_week).toBe('2026-W43');
    expect(ha01.open_pending).toBe(1);
    expect(ha01.shop).toBe('尖沙咀');
    expect(ha01.om).toBe('Ivy');
  });

  it('部分沒回覆計 1 次；最近一週已回覆則連續紀錄歸零', async () => {
    const report = await getZeroSalesNoReplyByStore();
    const ha02 = report.stores.find((s) => s.site_code === 'HA02')!;
    expect(ha02.required_weeks).toBe(2);
    expect(ha02.missed_weeks).toBe(1); // W40 部分沒回覆（B2）
    expect(ha02.missed_full_weeks).toBe(0);
    expect(ha02.missed_partial_weeks).toBe(1);
    expect(ha02.replied_weeks).toBe(1);
    expect(ha02.items_required).toBe(3); // W40 2 + W41 1
    expect(ha02.items_missed).toBe(1);
    expect(ha02.reply_rate).toBeCloseTo(2 / 3, 5);
    expect(ha02.streak).toBe(0); // 最近已封存週次（W41）全部回覆
    expect(ha02.latest_result).toBe('replied');
    expect(ha02.open_pending).toBe(1); // W43 只回了 B1
    expect(ha02.open_total).toBe(2);
  });

  it('新店由第一次上榜起計；開放週次不計次數', async () => {
    const report = await getZeroSalesNoReplyByStore();
    const ha03 = report.stores.find((s) => s.site_code === 'HA03')!;
    expect(ha03.required_weeks).toBe(1);
    expect(ha03.missed_weeks).toBe(1);
    expect(ha03.reply_rate).toBe(0);
    expect(ha03.first_week).toBe('2026-W41');
    expect(ha03.open_pending).toBe(1);
    expect(ha03.open_week).toBe('2026-W43');

    expect(report.open_batch).toEqual({
      week_label: '2026-W43',
      date: '2026-10-19',
      pending: 3, // HA01 1 + HA02 1 + HA03 1
      stores: 3,
    });
  });

  it('篩選：關鍵字（Site／店舖／OM）與最少次數', async () => {
    const report = await getZeroSalesNoReplyByStore();
    expect(filterZeroSalesNoReplyRows(report.stores, { minMissed: 2 })).toHaveLength(0);
    expect(filterZeroSalesNoReplyRows(report.stores, { minMissed: 1 })).toHaveLength(3);
    expect(filterZeroSalesNoReplyRows(report.stores, { q: 'ha03' })).toHaveLength(1);
    expect(filterZeroSalesNoReplyRows(report.stores, { q: '銅鑼灣' })[0]!.site_code).toBe('HA03');
    expect(filterZeroSalesNoReplyRows(report.stores, { q: 'ken' })[0]!.site_code).toBe('HA03');
  });

  it('Excel 匯出含各店列與註解；無符合資料時拒絕', async () => {
    const report = await getZeroSalesNoReplyByStore();
    const buffer = await buildZeroSalesNoReplyExportBuffer(report.stores, {
      firstWeek: report.first_week,
      lastWeek: report.last_week,
      generatedAt: report.as_of,
      storeCount: report.stores.length,
      missedTotal: report.missed_total,
      openWeek: report.open_batch?.week_label ?? '',
    });
    expect(buffer.length).toBeGreaterThan(0);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    const sheet = wb.getWorksheet('各店沒回覆次數');
    expect(sheet).toBeTruthy();
    expect(sheet!.getCell(1, 6).value).toBe('沒回覆次數');
    // 3 間店 + 標題 + 註解區
    expect(sheet!.rowCount).toBeGreaterThanOrEqual(8);
    const siteColumn = [2, 3, 4].map((r) => sheet!.getCell(r, 2).value);
    expect(siteColumn).toContain('HA01');
    expect(siteColumn).toContain('HA03');

    await expect(buildZeroSalesNoReplyExportBuffer([], {
      firstWeek: '', lastWeek: '', generatedAt: '', storeCount: 0, missedTotal: 0,
    })).rejects.toThrow(/沒有符合條件/);
  });
});
