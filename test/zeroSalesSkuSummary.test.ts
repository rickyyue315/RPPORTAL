import { describe, expect, it, beforeAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { PGlite } from '@electric-sql/pglite';
import type { Express } from 'express';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listMigrationFiles } from './migrateTest.js';
import { setPoolForTesting } from '../src/db/pool.js';
import { createApp } from '../src/app.js';
import { replaceStores } from '../src/services/stores.js';
import {
  createBatch as createZeroSalesBatch,
  listMyItems as listMyZeroSalesItems,
} from '../src/services/zeroSales.js';
import { createPortalSession, hashPassword } from '../src/services/portalAuth.js';
import { parseZeroSalesSkuSummaryWorkbook } from '../src/lib/zeroSalesSkuSummary.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** I14 報表「By SKU」檢視的完整 61 欄（與上游真實檔一致，用來模擬真檔） */
const BY_SKU_HEADERS = [
  'Item', 'Valuation Class', 'Buyer', 'Brand', 'SKU', 'SKU Desc', 'Adj. SST', 'Vendor MC',
  'Adj. MCH1', 'MCH2', 'MC', 'Item Status', 'Launch Date', 'Item Class', 'Supply Source',
  'Adj. Safety Stock', 'Shop Monthly Sold Qty (P90D)', 'Safety VS Monthly Sold Qty',
  'No. of Shop Carry', 'No. of RF Shop', 'No. of ND Shop with Stock', 'No. of OOS Shop',
  'No. of OOS Shop with replenish', 'No. of OOS Shop w/o replenish', 'No. of Potential OOS Shop',
  'No. of Potential OOS Shop with replenish', 'No. of Potential OOS Shop w/o replenish',
  'No. of Overstock Shop', 'No. of Overstock Shop (P90D 0 Sales)',
  'No. of Overstock Shop (>2*Monthly Sold Qty & >2pcs)', 'Excess Stock Qty (P90D 0 Sales)',
  'Excess Stock Qty (>2*Monthly Sold Qty & >2pcs)', 'Excess Stock Qty',
  'Excess Stock Value (P90D 0 Sales)', 'Excess Stock Value (>2*Monthly Sold Qty & >2pcs)',
  'Excess Stock Value', 'D001 Net Stock Qty (CM)', 'D001 Blocked Qty (CM)', 'D001 QI Qty (CM)',
  'WH Stock Qty (CM)', 'Shop Stock Qty (CM)', 'Total Stock Qty (CM)', 'WH Stock Value (CM)',
  'Shop Stock Value (CM)', 'Total Stock Value (CM)', 'WH Turnday (90D COGS)',
  'Shop Turnday (90D COGS)', 'Total Turnday (90D COGS)', 'Sold Qty (P90D)', 'Sold Qty (M-2)',
  'Sold Qty (M-1)', 'Sold Qty (CM - MTD)', 'Net Sales (P90D)', 'Net Sales (M-2)',
  'Net Sales (M-1)', 'Net Sales (CM - MTD)', 'D001 On Order PO Qty (CM)',
  'Shop On Order PO Qty (CM)', 'P90D Daily COGS', 'GP$ (P90D)', 'GP$ (M-2)', 'GP$ (M-1)',
  'GP$ (CM - MTD)',
];

async function buildBySkuXlsx(
  rows: Array<Record<string, string | number>>,
  opts: { headers?: string[]; skipHeader?: boolean; sheetName?: string } = {},
): Promise<Buffer> {
  const headers = opts.headers ?? BY_SKU_HEADERS;
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(opts.sheetName ?? 'By SKU');
  if (!opts.skipHeader) sheet.addRow(headers);
  for (const r of rows) sheet.addRow(headers.map((h) => r[h] ?? ''));
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** 一隻「全公司都賣得、本舖零銷售」的 SKU */
const sellableRow = {
  Item: 'A',
  Buyer: '135 - Cherie Cheung',
  Brand: 'EYG - EO YUNG GAM(HAN BANG)',
  SKU: '1234567',
  'SKU Desc': 'BAMBOO FUNGUS 30G',
  'Supply Source': 'Warehouse',
  'Item Status': 'Active',
  'Shop Monthly Sold Qty (P90D)': 14,
  'No. of Shop Carry': 93,
  'No. of Overstock Shop (P90D 0 Sales)': 22,
  'Shop Stock Qty (CM)': '12,400',
  'WH Stock Qty (CM)': 900,
  'Total Stock Qty (CM)': 13300,
  'Sold Qty (P90D)': '1,240',
  'Net Sales (P90D)': '48,300.50',
  'GP$ (P90D)': '19,320',
};

describe('parseZeroSalesSkuSummaryWorkbook', () => {
  it('真實 61 欄 By SKU 檔：按欄名取值，千分位轉數字', async () => {
    const r = await parseZeroSalesSkuSummaryWorkbook(await buildBySkuXlsx([sellableRow]), 20000);
    expect(r.ok).toBe(true);
    expect(r.totalRows).toBe(1);
    const row = r.rows![0]!;
    expect(row.sku).toBe('1234567');
    expect(row.brand).toBe('EYG - EO YUNG GAM(HAN BANG)');
    expect(row.desc_text).toBe('BAMBOO FUNGUS 30G');
    expect(row.carry_shops).toBe(93);
    expect(row.zero_sale_shops).toBe(22);
    expect(row.sold_qty_p90d).toBe(1240);
    expect(row.net_sales_p90d).toBe(48300.5);
    expect(row.total_stock_qty).toBe(13300);
  });

  it('空白／缺值一律 null，絕不當 0', async () => {
    const buf = await buildBySkuXlsx([{
      Item: 'A',
      SKU: '9990001',
      'No. of Shop Carry': '',
      'No. of Overstock Shop (P90D 0 Sales)': '',
      'Sold Qty (P90D)': '',
    }]);
    const r = await parseZeroSalesSkuSummaryWorkbook(buf, 20000);
    expect(r.ok).toBe(true);
    const row = r.rows![0]!;
    expect(row.carry_shops).toBeNull();
    expect(row.zero_sale_shops).toBeNull();
    expect(row.sold_qty_p90d).toBeNull();
  });

  it('真的 0 件要保留為 0（與「冇資料」不可混淆）', async () => {
    const buf = await buildBySkuXlsx([{
      Item: 'A',
      SKU: '9990002',
      'No. of Shop Carry': 93,
      'No. of Overstock Shop (P90D 0 Sales)': 93,
      'Sold Qty (P90D)': 0,
    }]);
    const r = await parseZeroSalesSkuSummaryWorkbook(buf, 20000);
    expect(r.rows![0]!.sold_qty_p90d).toBe(0);
    expect(r.rows![0]!.zero_sale_shops).toBe(93);
  });

  it('Total／總計 合計列自動剔除，不會重複計入', async () => {
    const buf = await buildBySkuXlsx([
      sellableRow,
      { Item: 'Total', SKU: 'TOTAL', 'No. of Shop Carry': 93, 'Sold Qty (P90D)': 999999 },
    ]);
    const r = await parseZeroSalesSkuSummaryWorkbook(buf, 20000);
    expect(r.ok).toBe(true);
    expect(r.totalRows).toBe(1);
    expect(r.rows!.map((x) => x.sku)).toEqual(['1234567']);
  });

  it('原表中間插入新欄、欄序調換仍正確對位', async () => {
    const headers = [...BY_SKU_HEADERS];
    headers.splice(18, 0, 'No. of Shop Carry (LLM)');
    const reversed = [...headers].reverse();
    for (const hs of [headers, reversed]) {
      const r = await parseZeroSalesSkuSummaryWorkbook(await buildBySkuXlsx([sellableRow], { headers: hs }), 20000);
      expect(r.ok).toBe(true);
      expect(r.rows![0]!.carry_shops).toBe(93);
      expect(r.rows![0]!.sold_qty_p90d).toBe(1240);
    }
  });

  it('缺少必要欄位要講清楚缺哪一欄（例如上載錯 By Shop 檔）', async () => {
    const headers = BY_SKU_HEADERS.filter((h) => h !== 'No. of Shop Carry');
    const r = await parseZeroSalesSkuSummaryWorkbook(await buildBySkuXlsx([sellableRow], { headers }), 20000);
    expect(r.ok).toBe(false);
    expect(r.errors?.[0]?.field).toBe('header');
    expect(r.errors?.[0]?.reason).toContain('No. of Shop Carry');
  });

  it('SKU 重複要擋（否則同一 SKU 兩個數字，店舖頁不知信哪個）', async () => {
    const buf = await buildBySkuXlsx([sellableRow, sellableRow]);
    const r = await parseZeroSalesSkuSummaryWorkbook(buf, 20000);
    expect(r.ok).toBe(false);
    expect(r.errors?.some((e) => e.reason.includes('重複'))).toBe(true);
  });

  it('缺可選欄只提示、不拒絕', async () => {
    const headers = BY_SKU_HEADERS.filter((h) => h !== 'Net Sales (P90D)');
    const r = await parseZeroSalesSkuSummaryWorkbook(await buildBySkuXlsx([sellableRow], { headers }), 20000);
    expect(r.ok).toBe(true);
    expect(r.missingOptional).toContain('Net Sales (P90D)');
    expect(r.rows![0]!.net_sales_p90d).toBeNull();
  });
});

/**
 * 供應商自動匯出格式（ExcelJS 開唔到）：
 * 單一 Export 工作表、`<x:row>`／`<x:c>` 前綴 namespace、inline string、
 * 無 sharedStrings、儲存格無 `r` 屬性（只有位置）。
 * 2026-12-08 真實檔 By SKU_ALLSKU_08Dec2026.xlsx 就係呢種。
 */
async function buildVendorExportXlsx(
  headers: string[],
  rows: Array<Array<string | number>>,
  footer?: string,
): Promise<Buffer> {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const cell = (v: string | number) => (typeof v === 'number'
    ? `<x:c s="2"><x:v>${v}</x:v></x:c>`
    : (v === ''
      ? '<x:c s="2"/>'
      : `<x:c s="2" t="inlineStr"><x:is><x:t>${esc(v)}</x:t></x:is></x:c>`));
  const rowXml = (cells: Array<string | number>) => `<x:row>${cells.map(cell).join('')}</x:row>`;
  const sheetXml = '﻿<?xml version="1.0" encoding="utf-8"?>'
    + '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>'
    + rowXml(headers)
    + rows.map(rowXml).join('')
    + '<x:row />'
    + (footer ? rowXml([footer]) : '')
    + '</x:sheetData></x:worksheet>';
  const wbXml = '﻿<?xml version="1.0" encoding="utf-8"?>'
    + '<x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheets>'
    + '<x:sheet name="Export" sheetId="1" r:id="R1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" />'
    + '</x:sheets></x:workbook>';
  const JSZip = (await import('jszip')).default;
  const zip = new JSZip();
  zip.file('xl/workbook.xml', wbXml);
  zip.file('xl/worksheets/sheet1.xml', sheetXml);
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
}

describe('parseZeroSalesSkuSummaryWorkbook（供應商自動匯出格式）', () => {
  it('x: 前綴 namespace + inlineStr 都讀得到，數值與文字分得清', async () => {
    const buf = await buildVendorExportXlsx(BY_SKU_HEADERS, [
      // 用數字 cell 模擬 BI 匯出（numeric 用 <x:v>）
      BY_SKU_HEADERS.map((h) => {
        if (h === 'SKU') return '1234567';
        if (h === 'Brand') return 'EYG - EO YUNG GAM(HAN BANG)';
        if (h === 'SKU Desc') return 'BAMBOO FUNGUS 30G';
        if (h === 'No. of Shop Carry') return 93;
        if (h === 'No. of Overstock Shop (P90D 0 Sales)') return 22;
        if (h === 'Sold Qty (P90D)') return 1240;
        if (h === 'Shop Monthly Sold Qty (P90D)') return 14;
        return '';
      }),
    ]);
    const r = await parseZeroSalesSkuSummaryWorkbook(buf, 20000);
    expect(r.ok).toBe(true);
    expect(r.sheetName).toBe('Export');
    expect(r.totalRows).toBe(1);
    expect(r.rows![0]).toMatchObject({
      sku: '1234567',
      brand: 'EYG - EO YUNG GAM(HAN BANG)',
      desc_text: 'BAMBOO FUNGUS 30G',
      carry_shops: 93,
      zero_sale_shops: 22,
      sold_qty_p90d: 1240,
      monthly_sold: 14,
    });
  });

  it('檔尾「Applied filters」說明列（SKU 空白）會被略過，不會變成資料列', async () => {
    const buf = await buildVendorExportXlsx(BY_SKU_HEADERS, [
      BY_SKU_HEADERS.map((h) => (h === 'SKU' ? '1234567' : h === 'No. of Shop Carry' ? 93 : h === 'Sold Qty (P90D)' ? 5 : '')),
      BY_SKU_HEADERS.map((h) => (h === 'Item' ? 'Total' : '')),
    ], 'Applied filters:\nSITE_CODE is not HA21');
    const r = await parseZeroSalesSkuSummaryWorkbook(buf, 20000);
    expect(r.ok).toBe(true);
    expect(r.rows!.map((x) => x.sku)).toEqual(['1234567']);
  });

  it('Total 列 SKU 欄有值（真實檔為 "9465"）亦必須剔除', async () => {
    // 模擬真實檔尾：Total 列 63 格齊全，SKU 欄 = 9465，其餘為全公司合計
    const totalRow = BY_SKU_HEADERS.map((h) => {
      if (h === 'Item') return 'Total';
      if (h === 'Valuation Class') return 'Local Vendor (100% Return';
      if (h === 'Buyer') return '100 - Dummy';
      if (h === 'BRAND' || h === 'Brand') return 'ABB - ABIB';
      if (h === 'SKU') return 9465;
      if (h === 'No. of Shop Carry') return 93;
      if (h === 'Sold Qty (P90D)') return 10996669;
      return '';
    });
    const buf = await buildVendorExportXlsx(BY_SKU_HEADERS, [
      BY_SKU_HEADERS.map((h) => (h === 'SKU' ? '1234567' : h === 'No. of Shop Carry' ? 93 : h === 'Sold Qty (P90D)' ? 1240 : '')),
      totalRow,
    ], 'Applied filters:\r\ndummy filter (I14 SKU Summary) is not 0\r\nSITE_CODE is not HA21, HA43');
    const r = await parseZeroSalesSkuSummaryWorkbook(buf, 20000);
    expect(r.ok).toBe(true);
    expect(r.rows!.map((x) => x.sku)).toEqual(['1234567']);
    expect(r.rows!.some((x) => x.sku === '9465')).toBe(false);
  });

  it('Total 字頭落在第 2 欄（第 1 欄留空）亦要剔除', async () => {
    const buf = await buildVendorExportXlsx(BY_SKU_HEADERS, [
      BY_SKU_HEADERS.map((h) => (h === 'SKU' ? '1234567' : h === 'No. of Shop Carry' ? 93 : '')),
      BY_SKU_HEADERS.map((h, i) => {
        if (i === 0) return '';
        if (i === 1) return 'Total';
        if (h === 'SKU') return '9999';
        if (h === 'Sold Qty (P90D)') return 888888;
        return '';
      }),
    ]);
    const r = await parseZeroSalesSkuSummaryWorkbook(buf, 20000);
    expect(r.ok).toBe(true);
    expect(r.rows!.map((x) => x.sku)).toEqual(['1234567']);
  });

  it('表頭有 &gt; 等 XML 實體亦能對位（其餘欄不受影響）', async () => {
    const buf = await buildVendorExportXlsx(BY_SKU_HEADERS, []);
    const r = await parseZeroSalesSkuSummaryWorkbook(buf, 20000);
    // 冇資料列 → 明確報「沒有任何 SKU 資料列」，而不是「格式錯誤」
    expect(r.ok).toBe(false);
    expect(r.errors?.[0]?.reason).toContain('沒有任何 SKU 資料列');
    expect(r.missingOptional).toEqual([]);
  });
});

describe('零銷售批次附上 By SKU 匯總（店舖頁全公司對比）', () => {
  let app: Express;
  let db: PGlite;
  let agent: ReturnType<typeof request.agent>;
  let storeCookie = '';
  let storeCsrf = '';
  let batchWithSummary = '';
  let batchWithoutSummary = '';

  async function loginAdmin(a: ReturnType<typeof request.agent>): Promise<void> {
    const token = (await a.get('/api/csrf')).body.token;
    const res = await a.post('/api/admin/login').set('x-csrf-token', token).send({ username: 'admin', password: 'test-password' });
    expect(res.status).toBe(200);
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
    for (const file of await listMigrationFiles()) {
      let sql = await readFile(path.join(__dirname, '..', 'src', 'db', 'migrations', file), 'utf8');
      sql = sql.replace(/CREATE EXTENSION IF NOT EXISTS pgcrypto;\s*/g, '');
      await db.exec(sql);
    }
    await replaceStores([
      { site_code: 'HA02', shop: '駱克', regional: 'HK', class1: 'B', class2: 'B2', size: 'S', om: 'Ivy', type: 'T' },
    ]);
    await db.query(
      `INSERT INTO portal_users (username, display_name, role, site_code, password_hash, must_change_password, active, created_by)
       VALUES ('HA02', 'HA02', 'store', 'HA02', $1, false, true, 'test')
       ON CONFLICT (username) DO UPDATE SET active = true`,
      [await hashPassword('StoreTest1!ABCD')],
    );
    app = createApp();

    // 店舖 cookie：直接建立 portal session（不經登入流程，避免共用密碼影響）
    const user = await db.query<{ id: string }>(`SELECT id FROM portal_users WHERE username = 'HA02'`);
    const session = await createPortalSession(user.rows[0]!.id);
    const csrfRes = await request(app).get('/api/csrf');
    const csrfCookies = ((csrfRes.headers['set-cookie'] ?? []) as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
    storeCookie = `portal_session=${session.token}; ${csrfCookies}`;
    storeCsrf = csrfRes.body.token ?? '';

    // 批次一：附上 By SKU 匯總（A1 有全公司數字、A3 在匯總檔中不存在）
    const parsed = await parseZeroSalesSkuSummaryWorkbook(await buildBySkuXlsx([sellableRow]), 20000);
    const created = await createZeroSalesBatch({
      weekLabel: '2026-W45-summary-test',
      note: '',
      rows: [
        { siteCode: 'HA02', sku: '1234567', data: { Brand: 'EYG', 'SKU Desc': 'BAMBOO FUNGUS 30G' } },
        { siteCode: 'HA02', sku: '7654321', data: { Brand: 'EYG', 'SKU Desc': 'NOT IN SUMMARY' } },
      ],
      contentHash: `summary-${Date.now()}`,
      createdBy: 'test',
      autoFillRepeats: false,
      skuSummary: { rows: parsed.rows!, filename: 'by_sku.xlsx' },
    });
    batchWithSummary = created.batchId;

    // 批次二（較新）：冇附匯總 → 店舖頁不應出現 company（不會補 0）
    const noSummary = await createZeroSalesBatch({
      weekLabel: '2026-W46-nosummary-test',
      note: '',
      rows: [{ siteCode: 'HA02', sku: '8888888', data: { Brand: 'EYG' } }],
      contentHash: `nosummary-${Date.now()}`,
      createdBy: 'test',
      autoFillRepeats: false,
    });
    batchWithoutSummary = noSummary.batchId;

    agent = request.agent(app);
    await loginAdmin(agent);
  });

  it('批次記錄匯總行數與檔名', async () => {
    const r = await db.query<{ sku_summary_rows: number; sku_summary_filename: string }>(
      'SELECT sku_summary_rows, sku_summary_filename FROM zero_sales_batches WHERE id = $1',
      [batchWithSummary],
    );
    expect(Number(r.rows[0]!.sku_summary_rows)).toBe(1);
    expect(r.rows[0]!.sku_summary_filename).toBe('by_sku.xlsx');
  });

  it('店舖 API 為對得上的 SKU 回傳 company；對不上或該期冇匯總則 null', async () => {
    const items = await listMyZeroSalesItems('HA02', { batchId: batchWithSummary });
    const a1 = items.find((it) => it.sku === '1234567')!;
    expect(a1.company).toEqual({
      carry_shops: 93,
      zero_sale_shops: 22,
      sold_qty_p90d: 1240,
      monthly_sold: 14,
      net_sales_p90d: 48300.5,
    });
    // 派發檔有、匯總檔冇 → null（店舖頁不顯示，不會當 0）
    expect(items.find((it) => it.sku === '7654321')!.company).toBeNull();

    const other = await listMyZeroSalesItems('HA02', { batchId: batchWithoutSummary });
    expect(other[0]!.company).toBeNull();
  });

  it('API 回應帶 company 欄位，且不外洩 join 用的原始欄', async () => {
    const res = await request(app)
      .get(`/api/portal/zero-sales/my?batch_id=${batchWithSummary}`)
      .set('Cookie', storeCookie)
      .set('x-csrf-token', storeCsrf);
    expect(res.status).toBe(200);
    const a1 = (res.body.items as Array<Record<string, unknown>>).find((it) => it.sku === '1234567')!;
    expect(a1.company).toMatchObject({ carry_shops: 93, zero_sale_shops: 22, sold_qty_p90d: 1240 });
    expect(Object.keys(a1).some((k) => k.startsWith('co_'))).toBe(false);
  });

  it('上載路由：附同一個 By SKU 檔 → 201 並回覆蓋率', async () => {
    const dispatch = await buildBySkuXlsx([], {
      headers: ['Site Code', 'Shop Name', 'OM', 'Shop Nature', '店內庫存排名', 'Buyer', 'Brand', 'SKU',
        'SKU Desc', 'Adj. MCH1', 'MAKE UP 分類', 'RP Type', 'Safety Stock (現時)', 'Item Status',
        'Supply Source', 'Shop Stock Qty (LM)', 'Shop Stock Qty (CM)', 'Sold Qty (P90D)', 'Sold Qty (M-2)',
        'Sold Qty (M-1)', 'Sold Qty (CM - MTD)', 'Shop On Order PO Qty (CM)', '店舖回覆'],
      sheetName: 'Zero Sales',
    });
    // 重用同一份 buffer 再補資料：直接重寫（ExcelJS 每次 writeBuffer 都新時間戳，不能靠檔案比對）
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(dispatch as never);
    const ws = wb.getWorksheet('Zero Sales')!;
    ws.addRow(['HA02', '駱克', 'Ivy', 'Tourist', '1', '135 - Cherie Cheung', 'EYG', '1234567',
      'BAMBOO FUNGUS 30G', '03 - FOOD', 'Non-MAKE UP', 'RF', '6', 'Active',
      'Warehouse', '40', '42', '0', '0', '0', '0', '0', '']);
    ws.addRow(['HA02', '駱克', 'Ivy', 'Tourist', '2', '135 - Cherie Cheung', 'EYG', '0000NEW',
      'NEW ITEM', '03 - FOOD', 'Non-MAKE UP', 'RF', '6', 'Active',
      'Warehouse', '10', '12', '0', '0', '0', '0', '0', '']);
    const dispatchBuf = Buffer.from(await wb.xlsx.writeBuffer());

    const token = (await agent.get('/api/csrf')).body.token;
    const res = await agent
      .post('/api/admin/zero-sales/batches')
      .set('x-csrf-token', token)
      .field('week_label', '2026-W47-upload-summary')
      .attach('file', dispatchBuf, 'zero_sales.xlsx')
      .attach('sku_file', await buildBySkuXlsx([sellableRow]), 'by_sku.xlsx');

    expect(res.status).toBe(201);
    expect(res.body.skuSummary).toMatchObject({
      filename: 'by_sku.xlsx',
      rows: 1,
      dispatch_skus: 2,
      matched_skus: 1,
    });
    // 對不上的 SKU 要列出來方便追查
    expect(res.body.skuSummary.missing_skus).toContain('0000NEW');
  });

  it('全公司 9,600 行檔不會被 MAX_IMPORT_ROWS（1000）擋住', async () => {
    // 真實檔係「全公司所有 SKU」，行數遠超派發清單用的 MAX_IMPORT_ROWS，
    // 所以 By SKU 這條路要用獨立上限（config.skuSummaryMaxRows）。
    const many = Array.from({ length: 1200 }, (_, i) => ({
      SKU: `9${String(i).padStart(8, '0')}`,
      Item: 'A',
      'No. of Shop Carry': 93,
      'No. of Overstock Shop (P90D 0 Sales)': 10,
      'Sold Qty (P90D)': 1200,
    }));
    const bigBuf = await buildBySkuXlsx(many, { headers: BY_SKU_HEADERS });

    const created = await createZeroSalesBatch({
      weekLabel: '2026-W47-big-summary',
      note: '',
      rows: [{ siteCode: 'HA02', sku: '90000000000', data: { Brand: 'X' } }],
      contentHash: `big-${Date.now()}`,
      createdBy: 'test',
      autoFillRepeats: false,
    });
    const token = (await agent.get('/api/csrf')).body.token;
    const res = await agent
      .post(`/api/admin/zero-sales/batches/${created.batchId}/sku-summary`)
      .set('x-csrf-token', token)
      .attach('sku_file', bigBuf, 'big_by_sku.xlsx');
    expect(res.status).toBe(200);
    expect(res.body.skuSummary.rows).toBe(1200);
  });

  it('為既有批次補上匯總（不重新派發、不動回覆）→ 店舖即刻有 company', async () => {
    const token = (await agent.get('/api/csrf')).body.token;
    const res = await agent
      .post(`/api/admin/zero-sales/batches/${batchWithoutSummary}/sku-summary`)
      .set('x-csrf-token', token)
      .attach('sku_file', await buildBySkuXlsx([{ ...sellableRow, SKU: '8888888' }]), 'by_sku_w46.xlsx');
    expect(res.status).toBe(200);
    expect(res.body.replaced).toBe(false);
    expect(res.body.skuSummary).toMatchObject({ rows: 1, dispatch_skus: 1, matched_skus: 1 });

    // 批次本身沒被換掉（同一個 id、同一週次、開放狀態不變）
    const b = await db.query<{ week_label: string; closed_at: string | null; row_count: number; sku_summary_rows: number }>(
      'SELECT week_label, closed_at, row_count, sku_summary_rows FROM zero_sales_batches WHERE id = $1',
      [batchWithoutSummary],
    );
    expect(b.rows[0]!.week_label).toBe('2026-W46-nosummary-test');
    expect(Number(b.rows[0]!.row_count)).toBe(1);
    expect(Number(b.rows[0]!.sku_summary_rows)).toBe(1);

    const items = await listMyZeroSalesItems('HA02', { batchId: batchWithoutSummary });
    expect(items[0]!.company).toMatchObject({ carry_shops: 93, zero_sale_shops: 22, sold_qty_p90d: 1240 });
  });

  it('同一期再上載 = 取代（不會兩份數字並存）', async () => {
    const token = (await agent.get('/api/csrf')).body.token;
    const res = await agent
      .post(`/api/admin/zero-sales/batches/${batchWithoutSummary}/sku-summary`)
      .set('x-csrf-token', token)
      .attach('sku_file', await buildBySkuXlsx([{ ...sellableRow, SKU: '0000OTHER' }]), 'by_sku_w46_v2.xlsx');
    expect(res.status).toBe(200);
    expect(res.body.replaced).toBe(true);

    const cnt = await db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM zero_sales_sku_summary WHERE batch_id = $1',
      [batchWithoutSummary],
    );
    expect(cnt.rows[0]!.count).toBe('1');
    // 舊那份的 1234567 已被清除 → 該行不應再有全公司數字
    const items = await listMyZeroSalesItems('HA02', { batchId: batchWithoutSummary });
    expect(items[0]!.company).toBeNull();
  });

  it('批次不存在 → 404', async () => {
    const token = (await agent.get('/api/csrf')).body.token;
    const res = await agent
      .post('/api/admin/zero-sales/batches/11111111-1111-4111-8111-111111111111/sku-summary')
      .set('x-csrf-token', token)
      .attach('sku_file', await buildBySkuXlsx([sellableRow]), 'by_sku.xlsx');
    expect(res.status).toBe(404);
  });

  it('格式錯 → 400，原有匯總與批次完全不變', async () => {
    const before = await db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM zero_sales_sku_summary WHERE batch_id = $1',
      [batchWithoutSummary],
    );
    const token = (await agent.get('/api/csrf')).body.token;
    const res = await agent
      .post(`/api/admin/zero-sales/batches/${batchWithoutSummary}/sku-summary`)
      .set('x-csrf-token', token)
      .attach('sku_file', await buildBySkuXlsx([], { headers: ['Item', 'SKU', 'Sold Qty (P90D)'] }), 'bad.xlsx');
    expect(res.status).toBe(400);
    expect(res.body.field).toBe('sku_file');
    const after = await db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM zero_sales_sku_summary WHERE batch_id = $1',
      [batchWithoutSummary],
    );
    expect(after.rows[0]!.count).toBe(before.rows[0]!.count);
  });

  it('上載路由：By SKU 檔格式錯 → 400，且整批不建立', async () => {
    const before = await db.query<{ count: string }>('SELECT count(*)::text AS count FROM zero_sales_batches');
    const token = (await agent.get('/api/csrf')).body.token;
    const badBuf = await buildBySkuXlsx([], { headers: ['Item', 'SKU', 'Sold Qty (P90D)'] });
    const res = await agent
      .post('/api/admin/zero-sales/batches')
      .set('x-csrf-token', token)
      .field('week_label', '2026-W48-bad-summary')
      .attach('file', await buildBySkuXlsx([], { headers: ['Site Code', 'Shop Name', 'OM', 'Shop Nature', '店內庫存排名', 'Buyer', 'Brand', 'SKU', 'SKU Desc', 'Adj. MCH1', 'MAKE UP 分類', 'RP Type', 'Safety Stock (現時)', 'Item Status', 'Supply Source', 'Shop Stock Qty (LM)', 'Shop Stock Qty (CM)', 'Sold Qty (P90D)', 'Sold Qty (M-2)', 'Sold Qty (M-1)', 'Sold Qty (CM - MTD)', 'Shop On Order PO Qty (CM)', '店舖回覆'], sheetName: 'Zero Sales' }), 'zero_sales.xlsx')
      .attach('sku_file', badBuf, 'bad_by_sku.xlsx');

    expect(res.status).toBe(400);
    expect(res.body.field).toBe('sku_file');
    const after = await db.query<{ count: string }>('SELECT count(*)::text AS count FROM zero_sales_batches');
    expect(after.rows[0]!.count).toBe(before.rows[0]!.count);
  });
});
