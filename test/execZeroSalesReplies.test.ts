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
import { toHKDateString } from '../src/lib/time.js';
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

  // Seed stores
  await db.query(
    `INSERT INTO stores (site_code, shop, om) VALUES
      ('HC63', '沙田中心', 'Queenie'),
      ('HA01', '尖沙咀', 'Ivy'),
      ('HA03', '銅鑼灣', 'Ken')
     ON CONFLICT (site_code) DO NOTHING`,
  );

  // Seed 5 batches (W40..W44) to test range=4w vs all
  const batchIds: string[] = [];
  const weeks = ['2026-W40', '2026-W41', '2026-W42', '2026-W43', '2026-W44'];
  for (let i = 0; i < weeks.length; i++) {
    const r = await db.query<{ id: string }>(
      `INSERT INTO zero_sales_batches (week_label, row_count, store_count, created_by, created_at)
       VALUES ($1, 2, 2, 'admin', now() - (($2::int) * interval '7 days'))
       RETURNING id`,
      [weeks[i], (weeks.length - i) * 1],
    );
    batchIds.push(r.rows[0]!.id);
  }

  const pA = JSON.stringify({
    Brand: 'ANESSA',
    'SKU Desc': '防曬露 60ml',
    Buyer: 'Amy Lam',
    'Adj. MCH1': 'SUNCARE',
    'Shop Stock Qty (CM)': '12',
  });
  const pB = JSON.stringify({
    Brand: 'KISS ME',
    'SKU Desc': '眉彩膏 #08',
    Buyer: 'Carmen Ng',
    'Adj. MCH1': 'MAKE UP',
    'Shop Stock Qty (CM)': '8',
  });

  // W40 (oldest, outside 4w): SKU-A HC63 manual
  await db.query(
    `INSERT INTO zero_sales_items (batch_id, site_code, sku, payload, status, reason_code, reason_label, reason_note, replied_at, replied_by, reply_count)
     VALUES ($1, 'HC63', 'SKU-A', $2::jsonb, 'replied', 'seasonal', '4.季節性/非當季產品', '非當季', now() - interval '28 days', 'HC63', 1)`,
    [batchIds[0], pA],
  );

  // W41..W44 (latest 4w):
  // SKU-A: HC63 auto-filled (W41), HA01 manual (W42), HA03 manual (W43) -> 3 replies in 4w, 4 total across 3 stores (consensus!)
  await db.query(
    `INSERT INTO zero_sales_items (batch_id, site_code, sku, payload, status, reason_code, reason_label, reason_note, replied_at, replied_by, reply_count, auto_filled_at, auto_filled_from_week)
     VALUES ($1, 'HC63', 'SKU-A', $2::jsonb, 'replied', 'seasonal', '4.季節性/非當季產品', '非當季', now() - interval '21 days', '系統自動套用', 1, now() - interval '21 days', '2026-W40')`,
    [batchIds[1], pA],
  );
  await db.query(
    `INSERT INTO zero_sales_items (batch_id, site_code, sku, payload, status, reason_code, reason_label, reason_note, replied_at, replied_by, reply_count)
     VALUES ($1, 'HA01', 'SKU-A', $2::jsonb, 'replied', 'seasonal', '4.季節性/非當季產品', '天氣轉涼無人買', now() - interval '14 days', 'HA01', 1)`,
    [batchIds[2], pA],
  );
  await db.query(
    `INSERT INTO zero_sales_items (batch_id, site_code, sku, payload, status, reason_code, reason_label, reason_note, replied_at, replied_by, reply_count)
     VALUES ($1, 'HA03', 'SKU-A', $2::jsonb, 'replied', 'price_promo', '5.價格/推廣問題', '', now() - interval '7 days', 'HA03', 1)`,
    [batchIds[3], pA],
  );

  // SKU-B: HC63 admin reply (W44) + HA01 pending (must be excluded!)
  await db.query(
    `INSERT INTO zero_sales_items (batch_id, site_code, sku, payload, status, reason_code, reason_label, reason_note, replied_at, replied_by, reply_count)
     VALUES ($1, 'HC63', 'SKU-B', $2::jsonb, 'replied', 'no_display', '1.無陳列/陳列位置不佳', '無試用裝', now() - interval '1 day', '管理員代填（admin）', 1)`,
    [batchIds[4], pB],
  );
  await db.query(
    `INSERT INTO zero_sales_items (batch_id, site_code, sku, payload, status)
     VALUES ($1, 'HA01', 'SKU-B', $2::jsonb, 'pending')`,
    [batchIds[4], pB],
  );
});

describe('S27 Exec — Zero Sales Historical Store Replies API', () => {
  it('rejects unauthenticated requests', async () => {
    const r1 = await request(app).get('/api/portal/exec/zero-sales/replies');
    expect(r1.status).toBe(401);
    const r2 = await request(app).get('/api/portal/exec/zero-sales/replies/SKU-A');
    expect(r2.status).toBe(401);
    const r3 = await request(app).get('/api/portal/exec/zero-sales/replies/export');
    expect(r3.status).toBe(401);
  });

  it('aggregates all historical replied items and supports exec/admin access', async () => {
    const agent = request.agent(app);
    await loginAsAdmin(agent);

    const res = await agent.get('/api/portal/exec/zero-sales/replies');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    // 5 replied rows total (pending SKU-B excluded)
    expect(res.body.kpi.total_replies).toBe(5);
    expect(res.body.kpi.auto_filled_count).toBe(1);
    expect(res.body.kpi.manual_count).toBe(4);
    expect(res.body.kpi.unique_skus).toBe(2);
    expect(res.body.kpi.frequent_skus).toBe(1); // SKU-A has 4 >= 3
    expect(res.body.kpi.top_reason_code).toBe('seasonal');
    expect(res.body.kpi.note_count).toBe(4);
    expect(res.body.buyer_options).toEqual(['Amy Lam', 'Carmen Ng']);

    // SKU-A ranked #1 with consensus_flag = true (3 stores, 3/4 = 75% seasonal)
    expect(res.body.skus).toHaveLength(2);
    expect(res.body.skus[0].sku).toBe('SKU-A');
    // 從未上載 S27 → 存貨／在途一律 null（不可變 0），並回報 s27_meta 為 null
    expect(res.body.s27_meta).toBeNull();
    expect(res.body.skus[0].s27).toBeNull();
    expect(res.body.skus[0].reply_count).toBe(4);
    expect(res.body.skus[0].store_count).toBe(3);
    expect(res.body.skus[0].consensus_flag).toBe(true);
    expect(res.body.skus[1].sku).toBe('SKU-B');
    expect(res.body.skus[1].reply_count).toBe(1);

    // By buyer breakdown
    expect(res.body.by_buyer).toHaveLength(2);
    expect(res.body.by_buyer[0].buyer).toBe('Amy Lam');
    expect(res.body.by_buyer[0].reply_count).toBe(4);
    expect(res.body.by_buyer[0].sku_count).toBe(1);
    expect(res.body.by_buyer[0].frequent_sku_count).toBe(1);
    expect(res.body.by_buyer[0].top_skus[0].sku).toBe('SKU-A');
    expect(res.body.by_buyer[1].buyer).toBe('Carmen Ng');
    expect(res.body.by_buyer[1].reply_count).toBe(1);

    // By store breakdown
    expect(res.body.by_store[0].site_code).toBe('HC63');
    expect(res.body.by_store[0].reply_count).toBe(3);
  });

  it('supports source=manual, range=4w, buyer, reason, and keyword filters', async () => {
    const agent = request.agent(app);
    await loginAsAdmin(agent);

    const manualRes = await agent.get('/api/portal/exec/zero-sales/replies?source=manual');
    expect(manualRes.status).toBe(200);
    expect(manualRes.body.kpi.total_replies).toBe(4);
    expect(manualRes.body.kpi.auto_filled_count).toBe(0);

    const r4w = await agent.get('/api/portal/exec/zero-sales/replies?range=4w');
    expect(r4w.status).toBe(200);
    expect(r4w.body.kpi.total_replies).toBe(4); // W40 excluded
    expect(r4w.body.meta.from_week).toBe('2026-W41');
    expect(r4w.body.meta.to_week).toBe('2026-W44');

    const buyerRes = await agent.get('/api/portal/exec/zero-sales/replies?buyer=Carmen%20Ng');
    expect(buyerRes.status).toBe(200);
    expect(buyerRes.body.kpi.total_replies).toBe(1);
    expect(buyerRes.body.skus[0].sku).toBe('SKU-B');

    const qRes = await agent.get('/api/portal/exec/zero-sales/replies?q=%E8%A9%A6%E7%94%A8%E8%A3%9D');
    expect(qRes.status).toBe(200);
    expect(qRes.body.kpi.total_replies).toBe(1);
    expect(qRes.body.skus[0].sku).toBe('SKU-B');
  });

  it('returns chronological per-SKU store reply detail with source classification', async () => {
    const agent = request.agent(app);
    await loginAsAdmin(agent);

    const resA = await agent.get('/api/portal/exec/zero-sales/replies/SKU-A');
    expect(resA.status).toBe(200);
    expect(resA.body.total_count).toBe(4);
    expect(resA.body.store_count).toBe(3);
    const sourcesA = resA.body.items.map((x: { source: string }) => x.source);
    expect(sourcesA).toContain('auto');
    expect(sourcesA).toContain('manual');

    const resB = await agent.get('/api/portal/exec/zero-sales/replies/SKU-B');
    expect(resB.status).toBe(200);
    expect(resB.body.items).toHaveLength(1);
    expect(resB.body.items[0].source).toBe('admin');

    const notFound = await agent.get('/api/portal/exec/zero-sales/replies/NO-SUCH-SKU');
    expect(notFound.status).toBe(404);
  });

  it('exports a 4-sheet Excel workbook and records audit event', async () => {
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
    expect(res.headers['content-type']).toContain('spreadsheetml.sheet');
    // 檔名日期用香港時區（UTC 版本喺 00:00–07:59 HKT 會變咗尋日）
    expect(String(res.headers['content-disposition'])).toContain(
      `ZeroSales_Reply_History_${toHKDateString(new Date())}.xlsx`,
    );

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as Buffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      '經常出現 SKU 原因統計',
      '歷次店舖回覆明細',
      '按 Buyer 原因統計',
      '按 SKU Status 原因統計',
    ]);
    expect(wb.worksheets[0]!.rowCount).toBe(3); // header + 2 SKUs
    expect(wb.worksheets[1]!.rowCount).toBe(6); // header + 5 replied rows
    expect(wb.worksheets[2]!.rowCount).toBe(3); // header + 2 Buyers
    expect(wb.worksheets[3]!.rowCount).toBe(2); // header + 1 status bucket（未有狀態）

    const audit = await db.query(`SELECT event_type FROM audit_events WHERE event_type = 'zero_sales_exec_reply_export'`);
    expect(audit.rows.length).toBeGreaterThanOrEqual(1);
  });
});
