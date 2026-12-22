import { beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import type { PoolClient } from 'pg';
import os from 'node:os';
import path from 'node:path';
import { readFile, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { listMigrationFiles } from './migrateTest.js';
import { setPoolForTesting } from '../src/db/pool.js';
import { config } from '../src/config.js';
import { createApp } from '../src/app.js';
import { isExcludedS27Buyer } from '../src/lib/s27Xlsx.js';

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

async function buildSampleS27Xlsx(reportDate: string, gmroiVal: number): Promise<string> {
  const wb = new ExcelJS.Workbook();

  const ws1 = wb.addWorksheet('說明');
  ws1.addRow(['S27 全年（12 個月）公司級 SKU 理想數量與真實 GMROI 分析報表']);
  ws1.addRow(['數據來源與期間', 'RPT-S27（全年：2025-12 至 2026-11；近 3 個月趨勢：2026-09 至 2026-11）']);
  ws1.addRow(['新品與季節品保護', `基準日 ${reportDate}；上市 ≤ 90 日為新品保護`]);

  const ws3 = wb.addWorksheet('保留分級 Summary');
  ws3.addRow(['① 保留分級總覽']);
  ws3.addRow(['保留分級', 'SKU 數', '佔總 SKU %', '佔實質活躍 %', 'Private Label 數', '季節品數', '12M 實際 Net Sales', '12M 實際 GP$', '年化 Net Sales (12M)', '銷售佔比 %', '年化 GP$ (12M)', '毛利佔比 %', '毛利率 GP%', '全線存貨成本', '存貨成本佔比 %', '店舖存貨成本', '倉庫存貨成本', '全線 GMROI (含倉庫)', '店舖 GMROI (對照)', '管理行動建議']);
  ws3.addRow(['核心保留', 2, 1, 1, 1, 0, 1000000, 400000, 1000000, 1, 400000, 1, 0.4, 200000, 1, 100000, 100000, gmroiVal, 4.0, '重點保護']);
  ws3.addRow(['總計', 2, 1, 1, 1, 0, 1000000, 400000, 1000000, 1, 400000, 1, 0.4, 200000, 1, 100000, 100000, gmroiVal, 4.0, '']);
  ws3.addRow([]);
  ws3.addRow(['② 管理處置象限總覽']);
  ws3.addRow(['管理處置象限', 'SKU 數', '佔總 SKU %', '年化 Net Sales (12M)', '銷售佔比 %', '年化 GP$ (12M)', '毛利佔比 %', '毛利率 GP%', '全線存貨成本', '存貨佔比 %', '全線 GMROI (含倉庫)', '涉及在途採購單件數', '管理處置建議']);
  ws3.addRow(['🟡 帶病主力（保留但須即時介入）', 1, 0.5, 500000, 0.5, 200000, 0.5, 0.4, 120000, 0.6, 1.67, 100, '優先救治']);
  ws3.addRow(['🟢 健康主力（維持供應）', 1, 0.5, 500000, 0.5, 200000, 0.5, 0.4, 80000, 0.4, 2.5, 0, '維持供應']);
  ws3.addRow(['總計', 2, 1, 1000000, 1, 400000, 1, 0.4, 200000, 1, gmroiVal, 100, '']);

  const ws4 = wb.addWorksheet('問題 SKU 分析');
  ws4.addRow(['① 問題等級總覽']);
  ws4.addRow(['問題等級', 'SKU 數', '佔已評分 SKU %', '12M Net Sales', '銷售佔比 %', '12M GP$', '毛利率 GP%', '全線存貨成本', '存貨佔比 %', '全線 GMROI (含倉庫)', '平均問題分數', '涉及在途採購單件數', '等級定義與行動節奏']);
  ws4.addRow(['P1 嚴重', 1, 0.5, 500000, 0.5, 200000, 0.4, 120000, 0.6, 1.67, 62, 100, '即時處理']);
  ws4.addRow(['正常', 1, 0.5, 500000, 0.5, 200000, 0.4, 80000, 0.4, 2.5, 8, 0, '健康']);
  ws4.addRow(['總計', 2, 1, 1000000, 1, 400000, 0.4, 200000, 1, gmroiVal, 35, 100, '']);

  const ws6 = wb.addWorksheet('採購行動警示清單');
  ws6.addRow(['① 採購行動警示總覽']);
  ws6.addRow(['警示類別', '觸發條件說明', '涉及 SKU 數', '涉及全線存貨成本', '涉及在途採購單件數', '涉及倉庫鎖定件數', '建議行動']);
  ws6.addRow(['🛑長尾／停售仍有在途採購單', '長尾有在途單', 1, 120000, 100, 0, '截停 PO']);
  ws6.addRow(['總計（去重後涉及 SKU）', '', 1, 120000, 100, 0, '']);

  const ws9 = wb.addWorksheet('Cate 理想數量 (MCH1)');
  ws9.addRow(['各 Cate（MCH1）']);
  ws9.addRow(['MCH1', '總主檔 SKU 數', '實質活躍 SKU 數', 'Private Label 活躍數', 'Private Label 佔比 %', '年化 Net Sales (12M)', '銷售佔比 %', '年化 GP$ (12M)', '毛利佔比 %', '毛利率 GP%', '全線存貨成本', '全線 GMROI (含倉庫)', '店舖 GMROI (對照)', '長尾精簡候選', '建議理想 SKU 下限', '建議理想 SKU 上限', '建議精簡 SKU 數 (按上限)', '建議精簡幅度 % (按上限)', 'P1 嚴重數', 'P2 優先數', '問題存貨成本', '管理行動建議']);
  ws9.addRow(['01 - SKIN CARE', 2, 2, 1, 0.5, 1000000, 1, 400000, 1, 0.4, 200000, gmroiVal, 4.0, 0, 1, 2, 0, 0, 1, 0, 120000, '維持']);
  ws9.addRow(['總計', 2, 2, 1, 0.5, 1000000, 1, 400000, 1, 0.4, 200000, gmroiVal, 4.0, 0, 1, 2, 0, 0, 1, 0, 120000, '']);

  const ws13 = wb.addWorksheet('SKU 保留建議明細');
  ws13.addRow(['SKU 明細']);
  ws13.addRow(['SKU', 'Brand', 'Major Vendor', 'SKU Desc', 'Buyer', 'Source Sub Type', '是否 Private Label', 'MCH1', 'MCH2', '零售價', '價格帶', 'Status', '保留分級', '保留／精簡原因', '行動警示標籤', '管理處置象限', '問題分數', '問題等級', '主要問題', '建議行動', '鋪貨店舖數 (Carry)', '連續零銷月數', '12M Net Sales', '12M GP$', '毛利率 GP%', '近3個月趨勢狀態', '店舖存貨成本', '倉庫存貨成本', '全線存貨成本', '全線存貨件數', '倉庫鎖定件數（Blocked＋QI）', '在途採購單件數', '全線周轉日數', '全線 GMROI (含倉庫)', '店舖 GMROI (對照)']);
  ws13.addRow(['110087702002', 'NUE - NEUE', 'V001', 'HYDRA SERUM', '108 - Wennie', '0400', '否', '01 - SKIN CARE', '0101 - FACE', 218, '$200–$399', 'Active', '核心保留', 'Top 80%', '🛑長尾／停售仍有在途採購單', '🟡 帶病主力（保留但須即時介入）', 62, 'P1 嚴重', '長尾仍有在途採購單', '截停在途單', 50, 0, 500000, 200000, 0.4, '平穩', 50000, 70000, 120000, 500, 0, 100, 90, 1.67, 4.0]);
  ws13.addRow(['110334027001', 'SII - SASATINNIE', 'V002', 'WATER GLOW MASK', '127 - Grace', '0300', '是', '01 - SKIN CARE', '0101 - FACE', 156, '$100–$199', 'Active', '核心保留', 'Top 80%', '', '🟢 健康主力（維持供應）', 8, '正常', '', '維持供應', 60, 0, 500000, 200000, 0.4, '上升', 40000, 40000, 80000, 400, 0, 0, 60, 2.5, 5.0]);

  const filePath = path.join(os.tmpdir(), `s27-test-${reportDate}-${Date.now()}.xlsx`);
  await wb.xlsx.writeFile(filePath);
  return filePath;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../src/db/migrations');
const MIGRATIONS = await listMigrationFiles();
let db: PGlite;
let app: ReturnType<typeof createApp>;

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
});

async function getCsrf(agent: ReturnType<typeof request.agent>): Promise<string> {
  const res = await agent.get('/api/csrf');
  return res.body.token as string;
}

describe('S27 Executive Dashboard (Plan B)', () => {
  it('supports Admin weekly upload, Exec read-only account, history switching, SKU filter, and CSV export', async () => {
    const adminAgent = request.agent(app);
    const adminCsrf = await getCsrf(adminAgent);

    // 1. Admin login
    const loginRes = await adminAgent
      .post('/api/admin/login')
      .set('X-CSRF-Token', adminCsrf)
      .send({ username: 'admin', password: 'test-admin-password-strong' });
    expect(loginRes.status).toBe(200);

    // 2. Upload two weekly S27 Excel files (2026-11-29 and 2026-12-06)
    const f1 = await buildSampleS27Xlsx('2026-11-29', 2.2);
    const f2 = await buildSampleS27Xlsx('2026-12-06', 2.46);
    try {
      const up1 = await adminAgent
        .post('/api/admin/s27/import')
        .set('X-CSRF-Token', adminCsrf)
        .attach('file', f1);
      if (up1.status !== 200) console.error('up1 failed:', up1.status, up1.body);
      expect(up1.status).toBe(200);
      expect(up1.body.batch.report_date).toBe('2026-11-29');
      expect(up1.body.skuCount).toBe(2);

      const up2 = await adminAgent
        .post('/api/admin/s27/import')
        .set('X-CSRF-Token', adminCsrf)
        .attach('file', f2);
      if (up2.status !== 200) console.error('up2 failed:', up2.status, up2.body);
      expect(up2.status).toBe(200);
      expect(up2.body.batch.report_date).toBe('2026-12-06');
      expect(up2.body.replaced).toBe(false);

      // Re-upload same date replaces cleanly
      const up2Again = await adminAgent
        .post('/api/admin/s27/import')
        .set('X-CSRF-Token', adminCsrf)
        .attach('file', f2);
      expect(up2Again.status, JSON.stringify(up2Again.body)).toBe(200);
      expect(up2Again.body.replaced).toBe(true);
    } finally {
      await unlink(f1).catch(() => undefined);
      await unlink(f2).catch(() => undefined);
    }

    // 3. Create Exec read-only account
    const accRes = await adminAgent
      .post('/api/admin/s27/exec-accounts')
      .set('X-CSRF-Token', adminCsrf)
      .send({ username: 'EXEC01', display_name: '管理層' });
    expect(accRes.status).toBe(201);
    const execPass = accRes.body.account.initial_password as string;
    expect(execPass.length).toBeGreaterThanOrEqual(12);

    // 4. Unauthenticated access to Exec API is rejected
    const unauth = await request(app).get('/api/portal/exec/s27/overview');
    expect(unauth.status).toBe(401);

    // 5. Exec logs in with personal password
    const execAgent = request.agent(app);
    const execCsrf = await getCsrf(execAgent);
    const execLogin = await execAgent
      .post('/api/portal/exec/login')
      .set('X-CSRF-Token', execCsrf)
      .send({ username: 'EXEC01', password: execPass });
    expect(execLogin.status).toBe(200);
    expect(execLogin.body.actor.kind).toBe('exec');

    // Exec cannot access Admin API
    const forbiddenAdmin = await execAgent.get('/api/admin/s27/batches');
    expect(forbiddenAdmin.status).toBe(401);

    // 5b. Admin 見到的「最後登入」必須是香港時間（HKT），不可回傳 UTC
    const accList = await adminAgent.get('/api/admin/s27/exec-accounts');
    expect(accList.status).toBe(200);
    const execRow = (accList.body.accounts as { username: string; last_login_at: string | null }[]).find(
      (a) => a.username === 'EXEC01',
    );
    expect(execRow?.last_login_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    const shownMs = Date.parse(`${execRow!.last_login_at!.replace(' ', 'T')}+08:00`);
    // 剛登入不久：換算回 UTC 後應與現在相差數分鐘內（若誤用 UTC 會差足 8 小時）
    expect(Math.abs(Date.now() - shownMs)).toBeLessThan(5 * 60_000);

    // 6. Exec fetches latest overview & verifies 2-week trend + WoW previous
    const ov = await execAgent.get('/api/portal/exec/s27/overview');
    expect(ov.status).toBe(200);
    expect(ov.body.selected.report_date).toBe('2026-12-06');
    expect(ov.body.previous.report_date).toBe('2026-11-29');
    expect(ov.body.trend).toHaveLength(2);

    // 7. Exec switches to historical week & filters P1 SKUs
    const histSkus = await execAgent.get('/api/portal/exec/s27/skus?date=2026-11-29&probLevel=P1%20嚴重');
    expect(histSkus.status).toBe(200);
    expect(histSkus.body.reportDate).toBe('2026-11-29');
    expect(histSkus.body.total).toBe(1);
    expect(histSkus.body.rows[0].sku).toBe('110087702002');

    // 8. Exec exports color-coded Excel (.xlsx)
    const xlsxRes = await execAgent
      .get('/api/portal/exec/s27/skus/export?date=2026-12-06')
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(xlsxRes.status).toBe(200);
    expect(xlsxRes.headers['content-type']).toContain(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    const outWb = new ExcelJS.Workbook();
    await outWb.xlsx.load(xlsxRes.body as Buffer);
    const outWs = outWb.getWorksheet('SKU 保留建議明細');
    expect(outWs).toBeTruthy();
    expect(outWs!.rowCount).toBe(5); // 2 行頁首水印 + 1 表頭 + 2 SKUs
    // 頁首水印要帶匯出人／時間／IP，外流檔案可追溯
    const traceBand = String(outWs!.getCell(1, 1).value ?? '');
    expect(traceBand).toContain('禁止轉發');
    expect(traceBand.toLowerCase()).toContain('exec01');
    expect(traceBand).toContain('2026-12-06');
    expect(String(outWs!.getCell(2, 1).value ?? '')).toContain('稽核日誌');
    expect(outWs!.getRow(3).getCell(1).value).toBe('報表日期');
    expect(outWs!.getRow(4).getCell(2).value).toBe('110087702002');
    expect(outWs!.getRow(4).getCell(10).value).toBe('P1 嚴重');

    // 9. Exec fetches GMROI period-over-period SKU attribution
    // Adjust 2026-12-06 SKU stock & GP slightly to test positive/negative decomposition
    await db.query(
      `UPDATE s27_sku_details
          SET gp_12m = 260000, stock_cost = 60000,
              extra_json = jsonb_set(extra_json, '{whStock}', '20000'::jsonb)
        WHERE sku = '110334027001'
          AND batch_id = (SELECT id FROM s27_batches WHERE report_date = '2026-12-06')`,
    );
    await db.query(
      `UPDATE s27_sku_details
          SET stock_cost = 150000,
              extra_json = jsonb_set(extra_json, '{whStock}', '100000'::jsonb)
        WHERE sku = '110087702002'
          AND batch_id = (SELECT id FROM s27_batches WHERE report_date = '2026-12-06')`,
    );

    const attrRes = await execAgent.get('/api/portal/exec/s27/gmroi-attribution?from=2026-11-29&to=2026-12-06');
    expect(attrRes.status).toBe(200);
    expect(attrRes.body.availableDates).toEqual(['2026-12-06', '2026-11-29']);
    expect(attrRes.body.summary.fromDate).toBe('2026-11-29');
    expect(attrRes.body.summary.toDate).toBe('2026-12-06');
    const sum = attrRes.body.summary;
    // Exact decomposition identity: gpEffectTotal + stockEffectTotal === deltaGmroi
    expect(sum.gpEffectTotal + sum.stockEffectTotal).toBeCloseTo(sum.deltaGmroi, 8);
    expect(attrRes.body.topPositive).toHaveLength(1);
    expect(attrRes.body.topPositive[0].sku).toBe('110334027001');
    expect(attrRes.body.topPositive[0].contribution).toBeGreaterThan(0);
    expect(attrRes.body.topNegative).toHaveLength(1);
    expect(attrRes.body.topNegative[0].sku).toBe('110087702002');
    expect(attrRes.body.topNegative[0].driver).toBe('wh_stock_up');
    expect(attrRes.body.topNegative[0].contribution).toBeLessThan(0);
  });

  it('automatically excludes resigned buyer 128 - Kammi Yu on import and in historical batches', async () => {
    expect(isExcludedS27Buyer('128 - Kammi Yu')).toBe(true);
    expect(isExcludedS27Buyer('128-kammi yu')).toBe(true);
    expect(isExcludedS27Buyer(' 128 - Kammi Yu (Resigned) ')).toBe(true);
    expect(isExcludedS27Buyer('128 - Kammi')).toBe(true);
    expect(isExcludedS27Buyer('108 - Wennie')).toBe(false);
    expect(isExcludedS27Buyer('127 - Grace')).toBe(false);
    expect(isExcludedS27Buyer('128 - Peter')).toBe(false);
    expect(isExcludedS27Buyer('1280 - Kammi')).toBe(false);
    expect(isExcludedS27Buyer('')).toBe(false);
    expect(isExcludedS27Buyer(null)).toBe(false);

    const adminAgent = request.agent(app);
    const adminCsrf = await getCsrf(adminAgent);
    const loginRes = await adminAgent
      .post('/api/admin/login')
      .set('X-CSRF-Token', adminCsrf)
      .send({ username: 'admin', password: 'test-admin-password-strong' });
    expect(loginRes.status).toBe(200);

    const execAgent = request.agent(app);
    const execCsrf = await getCsrf(execAgent);
    const accRes = await adminAgent
      .post('/api/admin/s27/exec-accounts')
      .set('X-CSRF-Token', adminCsrf)
      .send({ username: 'EXEC_KAMMI_TEST', display_name: 'Kammi Test' });
    expect(accRes.status).toBe(201);
    const execLogin = await execAgent
      .post('/api/portal/exec/login')
      .set('X-CSRF-Token', execCsrf)
      .send({ username: 'EXEC_KAMMI_TEST', password: accRes.body.account.initial_password });
    expect(execLogin.status).toBe(200);

    // 1. Import-time exclusion: workbook contains 128 - Kammi Yu in both Buyer summary and SKU details
    const srcPath = await buildSampleS27Xlsx('2026-12-13', 2.5);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(srcPath);
    await unlink(srcPath).catch(() => undefined);

    const ws3 = wb.getWorksheet('保留分級 Summary')!;
    ws3.addRow([]);
    ws3.addRow(['Buyer', '實質活躍 SKU 數', '核心保留', '長尾精簡候選', '長尾佔活躍 %', '長尾全線存貨成本', 'P1 嚴重數', 'P2 優先數', '問題存貨成本', '全線 GMROI (含倉庫)']);
    ws3.addRow(['108 - Wennie', 1, 1, 0, 0, 0, 1, 0, 120000, 1.67]);
    ws3.addRow(['128 - Kammi Yu', 1, 0, 1, 1, 50000, 1, 0, 50000, 0.2]);
    ws3.addRow(['總計', 2, 1, 1, 0.5, 50000, 2, 0, 170000, 1.1]);

    const ws13 = wb.getWorksheet('SKU 保留建議明細')!;
    ws13.addRow(['999999999001', 'OLD - BRAND', 'V999', 'KAMMI LEFTOVER SKU', '128 - Kammi Yu', '0100', '否', '01 - SKIN CARE', '0101 - FACE', 100, '$100–$199', 'Active', '長尾精簡候選', 'Legacy', '', '🔴 立即停單清貨', 80, 'P1 嚴重', '高庫存', '停單清貨', 10, 6, 10000, 4000, 0.4, '下跌', 30000, 20000, 50000, 200, 0, 0, 300, 0.08, 0.13]);

    const kammiXlsx = path.join(os.tmpdir(), `s27-kammi-${Date.now()}.xlsx`);
    await wb.xlsx.writeFile(kammiXlsx);
    try {
      const up = await adminAgent
        .post('/api/admin/s27/import')
        .set('X-CSRF-Token', adminCsrf)
        .attach('file', kammiXlsx);
      expect(up.status, JSON.stringify(up.body)).toBe(200);
      expect(up.body.skuCount).toBe(2);
    } finally {
      await unlink(kammiXlsx).catch(() => undefined);
    }

    const dbSkus = await db.query<{ sku: string }>(
      `SELECT sku FROM s27_sku_details WHERE batch_id = (SELECT id FROM s27_batches WHERE report_date = '2026-12-13') AND sku = '999999999001'`,
    );
    expect(dbSkus.rows).toHaveLength(0);

    // 2. Historical DB batch exclusion: inject 128 - Kammi Yu into an already-stored batch
    await db.query(
      `UPDATE s27_batches
          SET summary_json = jsonb_set(
            summary_json,
            '{buyers}',
            COALESCE(summary_json->'buyers', '[]'::jsonb) || '[{"buyer":"128 - Kammi Yu","activeSku":1,"coreSku":0,"longTailSku":1,"longTailPct":1,"longTailStock":50000,"p1":1,"p2":0,"probStock":50000,"sales12m":10000,"gp12m":4000,"gpPct":0.4,"stockCost":50000,"gmroi":0.08,"shopGmroi":0.13}]'::jsonb
          )
        WHERE report_date = '2026-12-06'`,
    );
    await db.query(
      `INSERT INTO s27_sku_details (
         batch_id, sku, brand, desc_text, buyer, is_pl, mch1, mch2, tier, quadrant, prob_level,
         sales_12m, gp_12m, gp_pct, stock_cost, gmroi, shop_gmroi, po_qty, blocked_qty, turndays, extra_json
       ) VALUES (
         (SELECT id FROM s27_batches WHERE report_date = '2026-12-06'),
         '999999999002', 'OLD - BRAND', 'KAMMI HISTORICAL SKU', '128 - Kammi Yu', false,
         '01 - SKIN CARE', '0101 - FACE', '長尾精簡候選', '🔴 立即停單清貨', 'P1 嚴重',
         10000, 4000, 0.4, 50000, 0.08, 0.13, 0, 0, 300, '{"shopStock":30000,"whStock":20000}'::jsonb
       )`,
    );

    const ovHist = await execAgent.get('/api/portal/exec/s27/overview?date=2026-12-06');
    expect(ovHist.status).toBe(200);
    const buyerNames = (ovHist.body.summary?.buyers ?? []).map((b: { buyer: string }) => b.buyer);
    expect(buyerNames).not.toContain('128 - Kammi Yu');
    for (const pt of ovHist.body.trend ?? []) {
      expect(Object.keys(pt.buyerGmroi ?? {})).not.toContain('128 - Kammi Yu');
    }
    const healthBuyers = (ovHist.body.charts?.stockHealthByBuyer ?? []).map((r: { label: string }) => r.label);
    expect(healthBuyers).not.toContain('128 - Kammi Yu');

    const byBuyer = await execAgent.get('/api/portal/exec/s27/skus?date=2026-12-06&buyer=128%20-%20Kammi%20Yu');
    expect(byBuyer.status).toBe(200);
    expect(byBuyer.body.total).toBe(0);
    expect(byBuyer.body.rows).toHaveLength(0);

    const bySearch = await execAgent.get('/api/portal/exec/s27/skus?date=2026-12-06&q=Kammi');
    expect(bySearch.status).toBe(200);
    expect(bySearch.body.total).toBe(0);
    expect(bySearch.body.rows).toHaveLength(0);

    const expRes = await execAgent
      .get('/api/portal/exec/s27/skus/export?date=2026-12-06')
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(expRes.status).toBe(200);
    const expWb = new ExcelJS.Workbook();
    await expWb.xlsx.load(expRes.body as Buffer);
    const expWs = expWb.getWorksheet('SKU 保留建議明細')!;
    const exportedSkus: string[] = [];
    expWs.eachRow((row, rowNumber) => {
      if (rowNumber >= 4) exportedSkus.push(String(row.getCell(2).value ?? ''));
    });
    expect(exportedSkus).not.toContain('999999999002');

    const attrHist = await execAgent.get('/api/portal/exec/s27/gmroi-attribution?from=2026-11-29&to=2026-12-06');
    expect(attrHist.status).toBe(200);
    expect(attrHist.body.summary.skuCount).toBe(2);
    const attrSkus = [
      ...(attrHist.body.topPositive ?? []).map((i: { sku: string }) => i.sku),
      ...(attrHist.body.topNegative ?? []).map((i: { sku: string }) => i.sku),
    ];
    expect(attrSkus).not.toContain('999999999002');
  });
});
