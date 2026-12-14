import { beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import type { PoolClient } from 'pg';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { listMigrationFiles } from './migrateTest.js';
import { setPoolForTesting } from '../src/db/pool.js';
import { config } from '../src/config.js';
import { createApp } from '../src/app.js';

function makePglitePool(db: PGlite): never {
  const clientLike = {
    async query(text: string, params?: unknown[]) {
      return db.query(text, params ?? []);
    },
    release: () => {},
  };
  return {
    query: async (text: string, params?: unknown[]) => db.query(text, params ?? []),
    connect: async (): Promise<PoolClient> => clientLike as PoolClient,
  } as never;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../src/db/migrations');
const MIGRATIONS = await listMigrationFiles();

let db: PGlite;
let app: ReturnType<typeof createApp>;

async function getCsrf(agent: ReturnType<typeof request.agent>): Promise<string> {
  const res = await agent.get('/api/csrf');
  return res.body.token as string;
}

async function loginAsAdmin(agent: ReturnType<typeof request.agent>) {
  const csrf = await getCsrf(agent);
  const res = await agent
    .post('/api/admin/login')
    .set('x-csrf-token', csrf)
    .send({ username: config.adminUsername, password: config.adminPassword });
  expect(res.status).toBe(200);
}

beforeAll(async () => {
  db = new PGlite();
  setPoolForTesting(makePglitePool(db));
  for (const file of MIGRATIONS) {
    let sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
    sql = sql.replace(/CREATE EXTENSION IF NOT EXISTS pgcrypto;\s*/g, '');
    await db.exec(sql);
  }
  config.adminUsername = 'admin';
  config.adminPassword = 'test-admin-password-strong';
  app = createApp();

  await db.query(
    `INSERT INTO stores (site_code, shop, om) VALUES
      ('HC63', '沙田中心', 'Queenie'),
      ('HA01', '尖沙咀', 'Ivy')
     ON CONFLICT (site_code) DO NOTHING`,
  );

  const batch = await db.query<{ id: string }>(
    `INSERT INTO zero_sales_batches (week_label, row_count, store_count, created_by, created_at)
     VALUES ('2026-W49', 3, 2, 'admin', now() - interval '3 days')
     RETURNING id`,
  );
  const batchId = batch.rows[0]!.id;

  const pA = JSON.stringify({
    Brand: 'ANESSA',
    'SKU Desc': '防曬露 60ml',
    Buyer: 'Amy Lam',
    'Adj. MCH1': 'SUNCARE',
    'Item Status': 'New',
    'Supply Source': 'Warehouse',
    'Shop Stock Qty (CM)': '12',
  });
  const pB = JSON.stringify({
    Brand: 'KISS ME',
    'SKU Desc': '眉彩膏 #08',
    Buyer: 'Carmen Ng',
    'Adj. MCH1': 'MAKE UP',
    'Item Status': 'Discontinue',
    'Supply Source': 'Vendor',
    'Shop Stock Qty (CM)': '8',
  });

  // SKU-A：兩間店回覆（零銷售但全線有貨、仍在途 → 入貨／派貨問題）
  // SKU-B：一間店回覆（S27 冇呢隻 SKU，必須保持 null，不可補 0）
  await db.query(
    `INSERT INTO zero_sales_items (batch_id, site_code, sku, payload, status, reason_code, reason_label, reason_note, replied_at, replied_by, reply_count)
     VALUES ($1, 'HC63', 'SKU-A', $2::jsonb, 'replied', 'no_display', '1.無陳列/陳列位置不佳', '放埋一邊', now() - interval '2 days', 'HC63', 1),
            ($1, 'HA01', 'SKU-A', $2::jsonb, 'replied', 'no_display', '1.無陳列/陳列位置不佳', '', now() - interval '1 day', 'HA01', 1),
            ($1, 'HC63', 'SKU-B', $3::jsonb, 'replied', 'seasonal', '4.季節性/非當季產品', '夏天先賣', now() - interval '1 day', 'HC63', 1)`,
    [batchId, pA, pB],
  );

  // 舊一期：數字故意唔同，用嚟證明只取最新一期
  const oldBatch = await db.query<{ id: string }>(
    `INSERT INTO s27_batches (report_date, period_label, total_sku, active_sku, po_alert_sku, has_details)
     VALUES ('2026-12-02', '2026-12', 1, 1, 0, TRUE)
     RETURNING id`,
  );
  await db.query(
    `INSERT INTO s27_sku_details (batch_id, sku, stock_cost, po_qty, blocked_qty, turndays, extra_json)
     VALUES ($1, 'SKU-A', 90000, 0, 0, 120, '{"stockQty": 900}'::jsonb)`,
    [oldBatch.rows[0]!.id],
  );

  // 最新一期（2026-12-09）
  const newBatch = await db.query<{ id: string }>(
    `INSERT INTO s27_batches (report_date, period_label, total_sku, active_sku, po_alert_sku, has_details)
     VALUES ('2026-12-09', '2026-12', 1, 1, 1, TRUE)
     RETURNING id`,
  );
  await db.query(
    `INSERT INTO s27_sku_details (batch_id, sku, stock_cost, po_qty, blocked_qty, turndays, gmroi, shop_gmroi, extra_json)
     VALUES ($1, ' sku-a ', 120000, 300, 25, 96.5, 1.67, 4.00, '{"stockQty": 1240, "status": "Active", "price": 218, "band": "$200–$399"}'::jsonb)`,
    [newBatch.rows[0]!.id],
  );
});

describe('S27 Exec — Zero Sales SKU joined with latest S27 stock / On Order PO', () => {
  it('attaches the latest S27 snapshot to each replied SKU and reports coverage', async () => {
    const agent = request.agent(app);
    await loginAsAdmin(agent);

    const res = await agent.get('/api/portal/exec/zero-sales/replies');
    expect(res.status).toBe(200);

    // 最新一期為 2026-12-09（唔係 12-02），覆蓋 2 款中 1 款
    expect(res.body.s27_meta).toEqual({ report_date: '2026-12-09', matched: 1, requested: 2 });

    const skuA = res.body.skus.find((s: { sku: string }) => s.sku.toUpperCase() === 'SKU-A');
    expect(skuA.sku_status).toBe('Active');
    expect(skuA.sku_status_source).toBe('s27');
    expect(skuA.price_band).toBe('$200–$399');
    expect(skuA.retail_price).toBe(218);
    expect(skuA.s27).toMatchObject({
      report_date: '2026-12-09',
      stock_qty: 1240,
      po_qty: 300,
      blocked_qty: 25,
      turndays: 96.5,
      gmroi: 1.67,
      shop_gmroi: 4,
      wh_ratio: 2.4,
      status: 'Active',
      price: 218,
      price_band: '$200–$399',
      flag: 'stock_and_po',
      flag_label: '有貨仍在途',
    });

    // S27 冇呢隻 SKU → s27 為 null，但 SKU Status 退回零銷售原表 Item Status
    const skuB = res.body.skus.find((s: { sku: string }) => s.sku === 'SKU-B');
    expect(skuB.s27).toBeNull();
    expect(skuB.sku_status).toBe('Discontinue');
    expect(skuB.sku_status_source).toBe('zero_sales');
    expect(skuB.price_band).toBe('');
    expect(skuB.retail_price).toBeNull();

    // 下拉選單與按 SKU Status 分類
    expect(res.body.sku_status_options).toEqual(['Active', 'Discontinue']);
    expect(res.body.price_band_options).toEqual(['$200–$399']);
    expect(res.body.by_status).toHaveLength(2);
    expect(res.body.by_status[0]).toMatchObject({ sku_status: 'Active', reply_count: 2, sku_count: 1 });
    expect(res.body.by_status[1]).toMatchObject({ sku_status: 'Discontinue', reply_count: 1, sku_count: 1 });
  });

  it('filters by skuStatus and priceBand', async () => {
    const agent = request.agent(app);
    await loginAsAdmin(agent);

    const byStatus = await agent.get('/api/portal/exec/zero-sales/replies?skuStatus=Discontinue');
    expect(byStatus.status).toBe(200);
    expect(byStatus.body.skus).toHaveLength(1);
    expect(byStatus.body.skus[0].sku).toBe('SKU-B');

    const byBand = await agent.get(`/api/portal/exec/zero-sales/replies?priceBand=${encodeURIComponent('$200–$399')}`);
    expect(byBand.status).toBe(200);
    expect(byBand.body.skus).toHaveLength(1);
    expect(byBand.body.skus[0].sku).toBe('SKU-A');

    const sortedGmroi = await agent.get('/api/portal/exec/zero-sales/replies?sort=gmroi_asc');
    expect(sortedGmroi.status).toBe(200);
    expect(sortedGmroi.body.skus[0].sku).toBe('SKU-A');
    expect(sortedGmroi.body.skus[1].sku).toBe('SKU-B');
  });

  it('classifies full-line out of stock and stock-without-on-order', async () => {
    const agent = request.agent(app);
    await loginAsAdmin(agent);

    // 直接改最新一期數字，驗證三種判斷（同一份 S27 批次內）
    await db.query(`UPDATE s27_sku_details SET po_qty = 0 WHERE upper(btrim(sku)) = 'SKU-A'`);
    let res = await agent.get('/api/portal/exec/zero-sales/replies');
    expect(res.body.skus.find((s: { sku: string }) => s.sku.toUpperCase() === 'SKU-A').s27.flag).toBe('stock_only');
    expect(res.body.skus.find((s: { sku: string }) => s.sku.toUpperCase() === 'SKU-A').s27.flag_label).toBe('有貨無在途');

    await db.query(`UPDATE s27_sku_details SET extra_json = '{"stockQty": 0}'::jsonb WHERE upper(btrim(sku)) = 'SKU-A'`);
    res = await agent.get('/api/portal/exec/zero-sales/replies');
    expect(res.body.skus.find((s: { sku: string }) => s.sku.toUpperCase() === 'SKU-A').s27.flag).toBe('out_of_stock');

    // 回復原狀，避免影響後面匯出測試
    await db.query(
      `UPDATE s27_sku_details SET po_qty = 300, extra_json = '{"stockQty": 1240, "status": "Active", "price": 218, "band": "$200–$399"}'::jsonb WHERE upper(btrim(sku)) = 'SKU-A'`,
    );
  });

  it('returns the same snapshot in the per-SKU detail drawer', async () => {
    const agent = request.agent(app);
    await loginAsAdmin(agent);

    const res = await agent.get('/api/portal/exec/zero-sales/replies/SKU-A');
    expect(res.status).toBe(200);
    expect(res.body.total_count).toBe(2);
    expect(res.body.s27.stock_qty).toBe(1240);
    expect(res.body.s27.po_qty).toBe(300);
    expect(res.body.s27.gmroi).toBe(1.67);
    expect(res.body.s27.shop_gmroi).toBe(4);
    expect(res.body.s27.wh_ratio).toBe(2.4);
    expect(res.body.s27_meta.matched).toBe(1);
  });

  it('adds the S27 columns to the SKU sheet of the Excel export', async () => {
    const agent = request.agent(app);
    await loginAsAdmin(agent);

    const res = await agent
      .get('/api/portal/exec/zero-sales/replies/export')
      .buffer(true)
      .parse((resStream, cb) => {
        const chunks: Buffer[] = [];
        resStream.on('data', (c: Buffer) => chunks.push(c));
        resStream.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as Buffer);
    const ws = wb.worksheets[0]!;
    const headers = (ws.getRow(1).values as unknown[]).slice(1).map((v) => String(v));
    expect(headers).toContain('SKU Status');
    expect(headers).toContain('Supply Source');
    expect(headers).toContain('零售價');
    expect(headers).toContain('價格帶');
    expect(headers).toContain('S27 報表日');
    expect(headers).toContain('全線存貨件數');
    expect(headers).toContain('在途採購單件數');
    expect(headers).toContain('貨況判斷');
    expect(headers).toContain('全線 GMROI');
    expect(headers).toContain('店舖 GMROI');
    expect(headers).toContain('倉庫倍率');

    const iStatus = headers.indexOf('SKU Status') + 1;
    const iSupply = headers.indexOf('Supply Source') + 1;
    const iPrice = headers.indexOf('零售價') + 1;
    const iBand = headers.indexOf('價格帶') + 1;
    const iDate = headers.indexOf('S27 報表日') + 1;
    const iStock = headers.indexOf('全線存貨件數') + 1;
    const iPo = headers.indexOf('在途採購單件數') + 1;
    const iFlag = headers.indexOf('貨況判斷') + 1;
    const iGmroi = headers.indexOf('全線 GMROI') + 1;
    const iShopGmroi = headers.indexOf('店舖 GMROI') + 1;
    const iWhRatio = headers.indexOf('倉庫倍率') + 1;
    const iSku = headers.indexOf('SKU') + 1;

    let rowA: ExcelJS.Row | null = null;
    ws.eachRow((row, n) => {
      if (n === 1) return;
      if (String(row.getCell(iSku).value).toUpperCase() === 'SKU-A') rowA = row;
    });
    expect(rowA).not.toBeNull();
    expect(String(rowA!.getCell(iStatus).value)).toBe('Active');
    expect(String(rowA!.getCell(iSupply).value)).toBe('Warehouse');
    expect(rowA!.getCell(iPrice).value).toBe(218);
    expect(String(rowA!.getCell(iBand).value)).toBe('$200–$399');
    expect(String(rowA!.getCell(iDate).value)).toBe('2026-12-09');
    expect(rowA!.getCell(iStock).value).toBe(1240);
    expect(rowA!.getCell(iPo).value).toBe(300);
    expect(String(rowA!.getCell(iFlag).value)).toBe('有貨仍在途');
    expect(rowA!.getCell(iGmroi).value).toBe(1.67);
    expect(rowA!.getCell(iShopGmroi).value).toBe(4);
    expect(rowA!.getCell(iWhRatio).value).toBe(2.4);
  });

  it('suppresses wh_ratio for normal Vendor items (<=1.05x) but retains it when Vendor has anomalous warehouse stock (>1.05x)', async () => {
    const agent = request.agent(app);
    await loginAsAdmin(agent);

    // 暫時喺最新一期（2026-12-09）插入 SKU-B（Supply Source = Vendor）
    const latestBatch = await db.query<{ id: string }>(
      `SELECT id FROM s27_batches WHERE report_date = '2026-12-09' LIMIT 1`,
    );
    const latestId = latestBatch.rows[0]!.id;

    // 1) 正常行貨直送：全線 GMROI = 店舖 GMROI = 2.10（倍率 1.0x）→ wh_ratio 必須為 null
    await db.query(
      `INSERT INTO s27_sku_details (batch_id, sku, stock_cost, po_qty, blocked_qty, turndays, gmroi, shop_gmroi, extra_json)
       VALUES ($1, 'SKU-B', 30000, 0, 0, 80, 2.10, 2.10, '{"stockQty": 200, "status": "Active"}'::jsonb)`,
      [latestId],
    );

    let res = await agent.get('/api/portal/exec/zero-sales/replies');
    let skuB = res.body.skus.find((s: { sku: string }) => s.sku === 'SKU-B');
    expect(skuB.supply_source).toBe('Vendor');
    expect(skuB.s27.gmroi).toBe(2.1);
    expect(skuB.s27.wh_ratio).toBeNull();

    // 2) 行貨異常有倉存：shop_gmroi 1.80 / gmroi 1.00 = 1.8x > 1.05x → 保留 wh_ratio 提醒檢查
    await db.query(
      `UPDATE s27_sku_details SET gmroi = 1.00, shop_gmroi = 1.80 WHERE batch_id = $1 AND sku = 'SKU-B'`,
      [latestId],
    );
    res = await agent.get('/api/portal/exec/zero-sales/replies');
    skuB = res.body.skus.find((s: { sku: string }) => s.sku === 'SKU-B');
    expect(skuB.s27.wh_ratio).toBe(1.8);

    // 清理測試資料
    await db.query(`DELETE FROM s27_sku_details WHERE batch_id = $1 AND sku = 'SKU-B'`, [latestId]);
  });

  it('leaves the S27 columns blank (not zero) when the latest S27 has no details', async () => {
    const agent = request.agent(app);
    await loginAsAdmin(agent);

    const bare = await db.query<{ id: string }>(
      `INSERT INTO s27_batches (report_date, period_label, total_sku, active_sku, has_details)
       VALUES ('2026-12-16', '2026-12', 0, 0, FALSE)
       RETURNING id`,
    );
    expect(bare.rows).toHaveLength(1);

    const res = await agent.get('/api/portal/exec/zero-sales/replies');
    expect(res.status).toBe(200);
    expect(res.body.s27_meta).toBeNull();
    expect(res.body.skus.every((s: { s27: unknown }) => s.s27 === null)).toBe(true);
  });
});
