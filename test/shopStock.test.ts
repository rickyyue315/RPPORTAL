import { beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import type { PoolClient } from 'pg';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listMigrationFiles } from './migrateTest.js';
import JSZip from 'jszip';
import ExcelJS from 'exceljs';
import request from 'supertest';
import { setPoolForTesting } from '../src/db/pool.js';
import { config } from '../src/config.js';
import { createApp } from '../src/app.js';
import { parseShopStockWorkbook } from '../src/lib/shopStockXlsx.js';
import {
  deleteShopStockBatch,
  deriveWeekLabel,
  getShopStockForStore,
  getShopStockSummary,
  getShopStockWeek,
  listShopStockBatches,
  ShopStockDateConflictError,
  ShopStockImportError,
  updateShopStockBatch,
  upsertShopStockBatch,
} from '../src/services/shopStock.js';
import { createPortalSession } from '../src/services/portalAuth.js';

/**
 * 「By Shop」不良存貨 Dashboard 測試。
 *
 * ⚠ 測試夾具**不包含真實報表**（真實檔含店舖金額）。所有 xlsx 都在執行時用
 *   jszip 動態產生，並刻意模擬上游匯出工具的非標準格式：`x:` 命名空間前綴、
 *   row/cell 無 `r` 座標、空白行自閉合。金額全部是假數。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

const MIGRATIONS = await listMigrationFiles();

let db: PGlite;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = new PGlite();
  setPoolForTesting(makePglitePool(db));
  for (const file of MIGRATIONS) {
    let sql = await readFile(path.join(__dirname, '..', 'src', 'db', 'migrations', file), 'utf8');
    // PGlite 內建 gen_random_uuid，pgcrypto extension 在 WASM build 未必可用
    sql = sql.replace(/CREATE EXTENSION IF NOT EXISTS pgcrypto;\s*/g, '');
    await db.exec(sql);
  }
  app = createApp();
});

// ---------------------------------------------------------------------------
// 夾具：模擬上游「非標準」xlsx
// ---------------------------------------------------------------------------

/** 報表 36 欄表頭（與真實檔一致，含半形 * 與 &） */
const HEADERS = [
  'Shop',
  'Site Code',
  'Site Chin Desc',
  'OM',
  'Shop Nature',
  'Shop Type',
  'No. of SKU Carry',
  'No. of RF SKU',
  'No. of ND SKU with Stock',
  'No. of OOS SKU',
  'No. of OOS SKU with replenish',
  'No. of OOS SKU w/o replenish',
  'No. of Potential OOS SKU',
  'No. of Potential OOS SKU with replenish',
  'No. of Potential OOS SKU w/o replenish',
  'No. of Overstock SKU',
  'No. of Overstock SKU (P90D 0 Sales)',
  'No. of Overstock SKU (>2*Monthly Sold Qty & >2pcs)',
  'Excess Stock Qty (P90D 0 Sales)',
  'Excess Stock Qty (>2*Monthly Sold Qty & >2pcs)',
  'Excess Stock Qty',
  'Excess Stock Value (P90D 0 Sales)',
  'Excess Stock Value (>2*Monthly Sold Qty & >2pcs)',
  'Excess Stock Value',
  'Shop Stock Qty (CM)',
  'Shop Stock Value (CM)',
  'Shop Turnday (90D COGS)',
  'Sold Qty (P90D)',
  'Sold Qty (M-2)',
  'Sold Qty (M-1)',
  'Sold Qty (CM - MTD)',
  'Net Sales (P90D)',
  'Net Sales (M-2)',
  'Net Sales (M-1)',
  'Net Sales (CM - MTD)',
  'P90D Daily COGS',
];

type CellValue = string | number | null;

/** 用「欄名 → 值」建一列（36 欄），未指定的欄留空 */
function makeRow(values: Record<string, CellValue>): CellValue[] {
  return HEADERS.map((header) => values[header] ?? null);
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 單一格；刻意不寫 `r` 座標（模擬上游），空格寫成自閉合 `<x:c />` */
function cellXml(value: CellValue): string {
  if (value === null || value === '') return '<x:c />';
  if (typeof value === 'number') return `<x:c><x:v>${value}</x:v></x:c>`;
  return `<x:c t="inlineStr"><x:is><x:t>${escapeXml(String(value))}</x:t></x:is></x:c>`;
}

/**
 * 產生非標準 xlsx：
 *   * 所有 XML part 的元素帶 `x:` 前綴、`xmlns:x=`
 *   * `<x:row>` / `<x:c>` 無 `r` 座標
 *   * 傳入空陣列 = 全空白列 → 自閉合 `<x:row />`
 */
async function buildNonStandardXlsx(
  rows: CellValue[][],
  headers: string[] = HEADERS,
): Promise<Buffer> {
  const rowXml = [headers as CellValue[], ...rows]
    .map((cells) => (cells.length === 0 ? '<x:row />' : `<x:row>${cells.map(cellXml).join('')}</x:row>`))
    .join('');

  const zip = new JSZip();
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<?xml version="1.0" encoding="utf-8"?><x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>${rowXml}</x:sheetData></x:worksheet>`,
  );
  zip.file(
    'xl/workbook.xml',
    `<?xml version="1.0" encoding="utf-8"?><x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="Export" sheetId="1" r:id="R1" /></x:sheets></x:workbook>`,
  );
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="utf-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet1.xml" Id="R1" /></Relationships>`,
  );
  zip.file(
    'xl/styles.xml',
    `<?xml version="1.0" encoding="utf-8"?><x:styleSheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:fonts><x:font /></x:fonts><x:fills><x:fill><x:patternFill patternType="none" /></x:fill></x:fills><x:borders><x:border /></x:borders><x:cellXfs><x:xf /></x:cellXfs></x:styleSheet>`,
  );
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="utf-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml" /><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" /><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml" /><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml" /></Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="utf-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/xl/workbook.xml" Id="R0" /></Relationships>`,
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

/** 列 A = Total 的全公司合計列（Site Code 刻意撞 HA02，模擬真實檔） */
function totalRow(soh: number, excess: number): CellValue[] {
  return makeRow({
    Shop: 'Total',
    'Site Code': 'HA02',
    'Site Chin Desc': 'AIRSIDE',
    OM: 'CANDY',
    'Shop Nature': 'Mix',
    'Shop Type': 'EXISTING',
    'No. of RF SKU': 999999,
    'No. of Overstock SKU (P90D 0 Sales)': 12,
    'Excess Stock Value (P90D 0 Sales)': excess,
    'Shop Stock Value (CM)': soh,
  });
}

/** 頁腳列：只有 A 欄有字（真實檔係 `Applied filters: …`） */
const FOOTER_ROW: CellValue[] = ['Applied filters: dummy filter (I14 Shop Summary) is not 0'];

/** 空白列（自閉合 `<x:row />`） */
const BLANK_ROW: CellValue[] = [];

const ROW_HA02 = makeRow({
  Shop: 'HA02 - 駱克',
  'Site Code': 'HA02',
  'Site Chin Desc': '駱克',
  OM: 'IVY',
  'Shop Nature': 'Local',
  'Shop Type': 'EXISTING',
  // RF SKU 同樣可能有千分位文字，必須安全轉成整數（Total 列的 999999 已剔除）
  'No. of RF SKU': '1,234',
  // SKU Carry = RF + ND with Stock（真實報表已核實）；比率分母用佢，唔用 RF
  'No. of SKU Carry': 2000,
  'No. of Overstock SKU (P90D 0 Sales)': 5,
  'No. of Overstock SKU (>2*Monthly Sold Qty & >2pcs)': 8,
  'Excess Stock Qty (P90D 0 Sales)': 40,
  'Excess Stock Qty (>2*Monthly Sold Qty & >2pcs)': 90,
  // 千分位逗號（字串）→ 解析時必須去掉
  'Excess Stock Value (P90D 0 Sales)': '100,000.25',
  'Excess Stock Value (>2*Monthly Sold Qty & >2pcs)': 310000,
  'Excess Stock Value': 410000.25,
  'Shop Stock Qty (CM)': 5000,
  'Shop Stock Value (CM)': 1000000,
  'Sold Qty (P90D)': 1200,
  'Net Sales (P90D)': 2500000,
});

const ROW_HD09 = makeRow({
  Shop: 'HD09 - 新威尼斯人',
  'Site Code': 'HD09',
  'Site Chin Desc': '新威尼斯人',
  OM: 'WINDY',
  'Shop Nature': 'Tourist',
  'Shop Type': 'EXISTING',
  'No. of RF SKU': 567,
  'No. of SKU Carry': 800,
  'No. of Overstock SKU (P90D 0 Sales)': 7,
  'Excess Stock Value (P90D 0 Sales)': 59999.75,
  'Shop Stock Value (CM)': 3000000,
  'Sold Qty (P90D)': 4000,
  'Net Sales (P90D)': 9000000,
});

/** SOH = 0 → 金額比率必須回 null，且不可拉低全公司加權比率 */
const ROW_HC71 = makeRow({
  Shop: 'HC71 - 東涌',
  'Site Code': 'HC71',
  'Site Chin Desc': '東涌',
  OM: 'IVY',
  'Shop Nature': 'Local',
  'Shop Type': 'NEW STORE',
  'No. of SKU Carry': 50,
  'No. of Overstock SKU (P90D 0 Sales)': 1,
  'Excess Stock Value (P90D 0 Sales)': 500,
  'Shop Stock Value (CM)': 0,
});

/**
 * 主夾具：3 間店（其中 1 間 SOH = 0）+ Total 列 + 空白列 + 頁腳列。
 * 加權比率 = (100000.25 + 59999.75) / (1000000 + 3000000) = 0.04
 * 盲目取平均會得到 ≈ 0.06，正好用來驗證加權數學。
 */
const FIXTURE_MAIN = [ROW_HA02, ROW_HD09, ROW_HC71, totalRow(4000000, 160000), BLANK_ROW, FOOTER_ROW];

/** 第二期：全公司加權比率 = 200000 / 2000000 = 0.10（WoW = +6pt） */
const FIXTURE_WEEK2 = [
  makeRow({
    Shop: 'HA02 - 駱克',
    'Site Code': 'HA02',
    'No. of RF SKU': 1200,
    'No. of SKU Carry': 2000,
    'Excess Stock Value (P90D 0 Sales)': 200000,
    'Shop Stock Value (CM)': 1000000,
  }),
  makeRow({
    Shop: 'HD09 - 新威尼斯人',
    'Site Code': 'HD09',
    'No. of RF SKU': 600,
    'No. of SKU Carry': 800,
    'Excess Stock Value (P90D 0 Sales)': 0,
    'Shop Stock Value (CM)': 1000000,
  }),
  makeRow({
    Shop: 'HC71 - 東涌',
    'Site Code': 'HC71',
    // 真 0 要保留為 0，不可和缺值混為一談
    'No. of RF SKU': 0,
    'No. of SKU Carry': 50,
    'Excess Stock Value (P90D 0 Sales)': 500,
    'Shop Stock Value (CM)': 0,
  }),
  totalRow(2000000, 200000),
  BLANK_ROW,
  FOOTER_ROW,
];

async function uploadBuffer(reportDate: string, buffer: Buffer, extra: { note?: string; kind?: string } = {}) {
  return upsertShopStockBatch({
    buffer,
    reportDate,
    reportKind: extra.kind ?? 'weekly',
    note: extra.note ?? '',
    uploadedBy: 'tester',
    maxRows: 500,
  });
}

async function upload(reportDate: string, rows: CellValue[][], extra: { note?: string; kind?: string } = {}) {
  return uploadBuffer(reportDate, await buildNonStandardXlsx(rows), extra);
}

/**
 * 同一份主夾具只產生一次 xlsx。`contentHash` 是**檔案位元組**雜湊，而 JSZip
 * 每次 build 都會寫入當下時間戳；重新 build 會得到不同位元組，重複上載就
 * 不會被當成 no-op（CI 較慢、跨過 2 秒 DOS 時間戳就會紅）。
 */
let cachedMainBuffer: Buffer | null = null;
async function mainBuffer(): Promise<Buffer> {
  cachedMainBuffer ??= await buildNonStandardXlsx(FIXTURE_MAIN);
  return cachedMainBuffer;
}

// ---------------------------------------------------------------------------
// 解析器
// ---------------------------------------------------------------------------

describe('shopStock xlsx parser', () => {
  it('rejects a workbook whose header lost a required column', async () => {
    const headers = HEADERS.map((h) => (h === 'Shop Stock Value (CM)' ? 'Shop Stock Value (LM)' : h));
    const parsed = await parseShopStockWorkbook(await buildNonStandardXlsx([ROW_HA02], headers), 500);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors?.[0]?.field).toBe('header');
    expect(parsed.errors?.[0]?.reason).toContain('Shop Stock Value (CM)');
  });

  it('drops the Column A = Total row, blank row and footer row, then maps values', async () => {
    const parsed = await parseShopStockWorkbook(await buildNonStandardXlsx(FIXTURE_MAIN), 500);
    expect(parsed.errors).toBeUndefined();
    expect(parsed.ok).toBe(true);
    // 3 間真店；Total 列雖然 Site Code 撞 HA02，但已先被剔除，所以不算重複
    expect(parsed.rows).toHaveLength(3);
    expect(parsed.skipped).toEqual({ total: 1, blank: 1, footer: 1 });
    expect(parsed.sourceRows).toBe(6);

    const ha02 = parsed.rows!.find((r) => r.siteCode === 'HA02')!;
    expect(ha02.shop).toBe('HA02 - 駱克');
    expect(ha02.om).toBe('IVY');
    expect(ha02.shopNature).toBe('Local');
    expect(ha02.shopType).toBe('EXISTING');
    expect(ha02.sourceRow).toBe(2);
    // 千分位逗號已去除
    expect(ha02.excessValue0sale).toBeCloseTo(100000.25, 6);
    expect(ha02.excessValueOver2).toBeCloseTo(310000, 6);
    expect(ha02.excessValueTotal).toBeCloseTo(410000.25, 6);
    expect(ha02.shopStockValueCm).toBeCloseTo(1000000, 6);
    expect(ha02.skuCount0sale).toBe(5);
    expect(ha02.skuCountOver2).toBe(8);
    expect(ha02.soldQtyP90d).toBeCloseTo(1200, 6);
    expect(ha02.netSalesP90d).toBeCloseTo(2500000, 6);

    // 空值必須是 null，不可變成 0
    const hc71 = parsed.rows!.find((r) => r.siteCode === 'HC71')!;
    expect(hc71.shopStockValueCm).toBe(0);
    expect(hc71.soldQtyP90d).toBeNull();
    expect(hc71.excessQtyOver2).toBeNull();

    expect(Object.keys(ha02.payload)).toHaveLength(HEADERS.length);
    expect(ha02.payload['Site Code']).toBe('HA02');
    // RF 不另設結構化欄位；原文保留在 payload，service 由這裡安全轉換
    expect(ha02.payload['No. of RF SKU']).toBe('1,234');
  });

  it('reports duplicate site codes (only after Total removal) with row numbers', async () => {
    const duplicate = makeRow({
      Shop: 'HA02 - 駱克 (重複)',
      'Site Code': 'HA02',
      'Excess Stock Value (P90D 0 Sales)': 1,
      'Shop Stock Value (CM)': 1,
    });
    const parsed = await parseShopStockWorkbook(
      await buildNonStandardXlsx([ROW_HA02, ROW_HD09, duplicate, totalRow(1, 1)]),
      500,
    );
    expect(parsed.ok).toBe(false);
    const dupError = parsed.errors?.find((e) => e.siteCode === 'HA02');
    expect(dupError?.reason).toContain('重複');
    expect(dupError?.reason).toContain('4');
  });

  it('still reads a standard xlsx produced by ExcelJS', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Export');
    sheet.addRow(HEADERS as unknown as string[]);
    sheet.addRow(ROW_HA02 as unknown as (string | number | null)[]);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    const parsed = await parseShopStockWorkbook(buffer, 500);
    expect(parsed.ok).toBe(true);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows![0]!.siteCode).toBe('HA02');
    expect(parsed.rows![0]!.excessValue0sale).toBeCloseTo(100000.25, 6);
  });

  it('returns an error (not a throw) for a non-xlsx buffer', async () => {
    const parsed = await parseShopStockWorkbook(Buffer.from('not a zip'), 500);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors?.[0]?.reason).toContain('無法讀取');
  });
});

// ---------------------------------------------------------------------------
// Service：上載 / 取代 / 趨勢
// ---------------------------------------------------------------------------

describe('shopStock service', () => {
  it('stores the first batch and reports unknown site codes as a warning', async () => {
    await db.query("INSERT INTO stores (site_code, shop) VALUES ('HA02', '駱克'), ('HD09', '新威尼斯人') ON CONFLICT DO NOTHING");
    const result = await upload('2026-10-25', FIXTURE_MAIN, { note: '第一期' });
    expect(result.replaced).toBe(false);
    expect(result.noop).toBe(false);
    expect(result.batch.report_date).toBe('2026-10-25');
    expect(result.batch.week_label).toBe('25Oct2026');
    expect(result.batch.report_kind).toBe('weekly');
    expect(result.batch.row_count).toBe(3);
    expect(result.batch.store_count).toBe(3);
    expect(result.batch.source_rows).toBe(6);
    expect(result.batch.skipped_rows).toBe(3);
    expect(result.skipped).toEqual({ total: 1, blank: 1, footer: 1 });
    // 前端批次表顯示 content_hash_short（前 8 位）
    expect(result.batch.content_hash_short).toHaveLength(8);
    expect(result.batch.content_hash.startsWith(result.batch.content_hash_short)).toBe(true);
    // HC71 未入 stores 主檔：只警告，不阻塞
    expect(result.unknownSites).toEqual(['HC71']);
  });

  it('computes the company ratio as weighted Σexcess / ΣSOH (never an average of store ratios)', async () => {
    const summary = await getShopStockSummary();
    const point = summary.series.find((p) => p.report_date === '2026-10-25')!;
    expect(point.total_soh).toBeCloseTo(4000000, 6);
    expect(point.total_excess).toBeCloseTo(160000, 6);
    // 加權：160000 / 4000000 = 0.04；若錯用各店平均會是 ≈ 0.06
    expect(point.ratio).toBeCloseTo(0.04, 10);
    expect(point.ratio).not.toBeCloseTo(0.06, 2);
    expect(point.store_count).toBe(3);
    expect(point.ratio_store_count).toBe(2);
    expect(point.excluded_store_count).toBe(1);
    expect(point.wow_delta_pt).toBeNull();
    expect(summary.company_avg_ratio).toBeCloseTo(0.04, 10);
    // Total 列的 999999 已剔除；HC71 缺 RF 值 → 不當 0，覆蓋 2/3 店
    expect(point.total_rf_sku).toBe(1801);
    expect(point.rf_store_count).toBe(2);
    expect(point.rf_sku_delta).toBeNull();
    expect(summary.kpi!.total_rf_sku).toBe(1801);
    expect(summary.kpi!.rf_store_count).toBe(2);
    // 不良存貨 SKU 佔店內貨品比率：Σ(5+7+1) ÷ Σ(2000+800+50) = 13/2850
    expect(point.total_sku_carry).toBe(2850);
    expect(point.ovs_carry_ratio).toBeCloseTo(13 / 2850, 12);
    expect(summary.kpi!.ovs_carry_ratio).toBeCloseTo(13 / 2850, 12);
    expect(summary.kpi!.ovs_carry_ratio_wow_delta_pt).toBeNull();
  });

  it('breaks the same weighted trend down by Shop Nature and OM', async () => {
    const summary = await getShopStockSummary();
    const total = summary.group_trend.total.points[0]!;
    expect(total.report_date).toBe('2026-10-25');
    expect(total.ratio).toBeCloseTo(0.04, 10);
    expect(total.ovs_carry_ratio).toBeCloseTo(13 / 2850, 12);

    // Nature：Local = HA02 + HC71（HC71 的 SOH = 0，只計 SKU 比率）
    const nature = new Map(summary.group_trend.nature.map((group) => [group.key, group]));
    expect([...nature.keys()]).toEqual(['local', 'tourist']);
    const local = nature.get('local')!.points[0]!;
    expect(local.total_soh).toBeCloseTo(1000000, 6);
    expect(local.total_excess).toBeCloseTo(100000.25, 6);
    expect(local.ratio).toBeCloseTo(0.10000025, 8);
    expect(local.sku_count_0sale).toBe(6);
    expect(local.total_sku_carry).toBe(2050);
    expect(local.ovs_carry_ratio).toBeCloseTo(6 / 2050, 12);
    // 門店比率平均會是 (0.1 + null) / 2；加權必須是 100000.25 / 1000000
    expect(local.ratio).not.toBeCloseTo(0.05, 2);

    const tourist = nature.get('tourist')!.points[0]!;
    expect(tourist.ratio).toBeCloseTo(59999.75 / 3000000, 12);
    expect(tourist.ovs_carry_ratio).toBeCloseTo(7 / 800, 12);

    // OM：IVY = HA02 + HC71；WINDY = HD09；以最新 SKU Carry 由大到小
    const om = new Map(summary.group_trend.om.map((group) => [group.key, group]));
    expect([...om.keys()]).toEqual(['om:IVY', 'om:WINDY']);
    expect(om.get('om:IVY')!.label).toBe('IVY');
    expect(om.get('om:IVY')!.points[0]!.ovs_carry_ratio).toBeCloseTo(6 / 2050, 12);
    expect(om.get('om:WINDY')!.points[0]!.ratio).toBeCloseTo(59999.75 / 3000000, 12);
  });

  it('returns null (not 0) for a store whose stock value is 0', async () => {
    const view = await getShopStockForStore('HC71');
    expect(view.has_data).toBe(true);
    expect(view.series[0]!.ratio).toBeNull();
    expect(view.kpi!.ratio).toBeNull();
    expect(view.kpi!.wow_delta_pt).toBeNull();
    expect(view.company_avg_ratio).toBeCloseTo(0.04, 10);
  });

  it('exposes the store KPI fields the portal page reads', async () => {
    const view = await getShopStockForStore('HA02');
    // 前端 KPI 卡固定讀 total_soh / total_excess / report_date / report_kind / ratio / wow_delta_pt
    expect(view.kpi!.total_soh).toBeCloseTo(1000000, 6);
    expect(view.kpi!.total_excess).toBeCloseTo(100000.25, 6);
    expect(view.kpi!.report_date).toBe('2026-10-25');
    expect(view.kpi!.report_kind).toBe('weekly');
    expect(view.kpi!.ratio).toBeCloseTo(0.10000025, 8);
    // 不良存貨 SKU ÷ 店內貨品 SKU：本店 5/2000；全公司同日 13/2850
    expect(view.kpi!.ovs_carry_ratio).toBeCloseTo(5 / 2000, 12);
    expect(view.kpi!.company_ovs_carry_ratio).toBeCloseTo(13 / 2850, 12);
    expect(view.series[0]!.ovs_carry_ratio).toBeCloseTo(5 / 2000, 12);
    expect(view.series[0]!.report_date).toBe('2026-10-25');
  });

  it('lists the week detail ranked by ratio with deltas against the previous period', async () => {
    const week = await getShopStockWeek('2026-10-25');
    expect(week).not.toBeNull();
    expect(week!.store_count).toBe(3);
    expect(week!.company_ratio).toBeCloseTo(0.04, 10);
    expect(week!.rows.map((r) => r.site_code)).toEqual(['HA02', 'HD09', 'HC71']);
    expect(week!.rows[0]!.ratio).toBeCloseTo(0.10000025, 8);
    expect(week!.rows[0]!.rank).toBe(1);
    expect(week!.rows[2]!.rank).toBeNull();
    expect(week!.rows[2]!.ratio).toBeNull();
    expect(week!.prev_report_date).toBeNull();
    expect(week!.rows[0]!.delta_pt).toBeNull();
    // 前端表頭用 totals；每店列沿用 deadstock_value / shop_stock_value / wow_delta_pt
    expect(week!.totals.ratio).toBeCloseTo(0.04, 10);
    expect(week!.totals.store_count).toBe(3);
    expect(week!.rows[0]!.deadstock_value).toBeCloseTo(100000.25, 6);
    expect(week!.rows[0]!.shop_stock_value).toBeCloseTo(1000000, 6);
    expect(week!.rows[0]!.wow_delta_pt).toBeNull();
    expect(week!.rows[0]!.rf_sku_count).toBe(1234);
    expect(week!.rows[0]!.prev_rf_sku_count).toBeNull();
    expect(week!.rows[0]!.rf_sku_delta).toBeNull();
    expect(week!.rows[0]!.ovs_carry_ratio).toBeCloseTo(5 / 2000, 12);
    expect(week!.rows[0]!.prev_ovs_carry_ratio).toBeNull();
    expect(week!.rows[0]!.ovs_carry_delta_pt).toBeNull();
    expect(week!.rows.find((r) => r.site_code === 'HC71')!.rf_sku_count).toBeNull();
    // HC71 無 RF 數，但有 SKU Carry（50）→ 1/50，唔再因為缺 RF 而係 null
    expect(week!.rows.find((r) => r.site_code === 'HC71')!.ovs_carry_ratio).toBeCloseTo(1 / 50, 12);
    expect(week!.totals.total_rf_sku).toBe(1801);
    expect(week!.totals.rf_store_count).toBe(2);
    expect(week!.totals.rf_sku_delta).toBeNull();
    expect(week!.totals.total_sku_carry).toBe(2850);
    expect(week!.totals.ovs_carry_ratio).toBeCloseTo(13 / 2850, 12);
  });

  it('adds a second period and reports WoW in percentage points', async () => {
    await upload('2026-11-01', FIXTURE_WEEK2);
    const summary = await getShopStockSummary();
    const dates = summary.series.map((p) => p.report_date);
    expect(dates).toEqual(['2026-10-25', '2026-11-01']);

    const week2 = summary.series[1]!;
    expect(week2.ratio).toBeCloseTo(0.1, 10);
    expect(week2.wow_delta_pt).toBeCloseTo(6, 8);
    expect(summary.kpi!.report_date).toBe('2026-11-01');
    expect(summary.kpi!.prev_report_date).toBe('2026-10-25');
    expect(week2.total_rf_sku).toBe(1800);
    expect(week2.rf_store_count).toBe(3);
    expect(week2.rf_sku_delta).toBe(-1);
    expect(summary.kpi!.total_rf_sku).toBe(1800);
    expect(summary.kpi!.rf_sku_delta).toBe(-1);
    // 第二期夾具沒有 Overstock SKU 欄 → Σ分子 = 0（COALESCE），ΣCarry = 2850 → 加權比率為真 0
    expect(week2.ovs_carry_ratio).toBe(0);
    expect(summary.kpi!.ovs_carry_ratio).toBe(0);
    expect(summary.kpi!.ovs_carry_ratio_wow_delta_pt).toBeCloseTo((0 - 13 / 2850) * 100, 10);

    // 第二期夾具沒有 Shop Nature / OM：分組走勢要保留該期為缺值（null），不可當 0%
    const tourist = summary.group_trend.nature.find((group) => group.key === 'tourist')!;
    expect(tourist.points[1]!.report_date).toBe('2026-11-01');
    expect(tourist.points[1]!.store_count).toBe(0);
    expect(tourist.points[1]!.ratio).toBeNull();
    expect(tourist.points[1]!.ovs_carry_ratio).toBeNull();
    // 第二期是最後上載的報表，但沒有 OM 欄值：以最新報表為準，
    // 所有期數（包括第一期）都會歸入「未填 OM」，不再沿用舊 OM。
    const unassigned = summary.group_trend.om.find((group) => group.key === 'unassigned')!;
    expect(unassigned.points[0]!.store_count).toBe(3);
    expect(unassigned.points[1]!.store_count).toBe(3);
    expect(summary.group_trend.om.some((group) => group.key === 'om:IVY')).toBe(false);

    const week = await getShopStockWeek('2026-11-01');
    const ha02 = week!.rows.find((r) => r.site_code === 'HA02')!;
    expect(ha02.prev_ratio).toBeCloseTo(0.10000025, 8);
    expect(ha02.delta_pt).toBeCloseTo((0.2 - 0.10000025) * 100, 6);
    expect(ha02.prev_rf_sku_count).toBe(1234);
    expect(ha02.rf_sku_delta).toBe(-34);
    // 第二期缺 Overstock SKU 欄 → 每店 SKU 比率為 null（缺值不當 0），與上期的差額亦為 null
    expect(ha02.prev_ovs_carry_ratio).toBeCloseTo(5 / 2000, 12);
    expect(ha02.ovs_carry_delta_pt).toBeNull();
    const hd09 = week!.rows.find((r) => r.site_code === 'HD09')!;
    expect(hd09.prev_rf_sku_count).toBe(567);
    expect(hd09.rf_sku_delta).toBe(33);
    expect(hd09.prev_ovs_carry_ratio).toBeCloseTo(7 / 800, 12);
    expect(hd09.ovs_carry_delta_pt).toBeNull();
    expect(week!.totals.total_rf_sku).toBe(1800);
    expect(week!.totals.rf_store_count).toBe(3);
    expect(week!.totals.rf_sku_delta).toBe(-1);
  });

  it('filters the summary by date range', async () => {
    const summary = await getShopStockSummary({ from: '2026-11-01' });
    expect(summary.series.map((p) => p.report_date)).toEqual(['2026-11-01']);
  });

  it('replaces the whole batch when re-uploading the same report_date (old batch deleted, new id)', async () => {
    const first = await upload('2026-11-08', [ROW_HA02, ROW_HD09]);
    expect(first.batch.store_count).toBe(2);
    expect(first.batch.row_count).toBe(2);

    const second = await uploadBuffer('2026-11-08', await mainBuffer());
    expect(second.replaced).toBe(true);
    expect(second.noop).toBe(false);
    // 整批取代 = 舊批次刪掉、新批次新 id（audit 靠 replacedBatch 追溯舊 id / 行數 / hash）
    expect(second.batch.id).not.toBe(first.batch.id);
    expect(second.replacedBatch).toEqual({
      id: first.batch.id,
      reportDate: '2026-11-08',
      dataCategory: 'p90d_0sales',
      rowCount: 2,
      contentHash: first.batch.content_hash,
    });
    expect(second.batch.store_count).toBe(3);
    expect(second.batch.row_count).toBe(3);

    // 舊批次與其明細必須完全消失（FK CASCADE）
    const oldRows = await db.query<{ cnt: number }>(
      'SELECT count(*)::int AS cnt FROM shop_stock_snapshots WHERE batch_id = $1',
      [first.batch.id],
    );
    expect(oldRows.rows[0]!.cnt).toBe(0);
    const oldBatch = await db.query<{ cnt: number }>(
      'SELECT count(*)::int AS cnt FROM shop_stock_batches WHERE id = $1',
      [first.batch.id],
    );
    expect(oldBatch.rows[0]!.cnt).toBe(0);

    const newRows = await db.query<{ cnt: number }>(
      'SELECT count(*)::int AS cnt FROM shop_stock_snapshots WHERE batch_id = $1',
      [second.batch.id],
    );
    expect(newRows.rows[0]!.cnt).toBe(3);

    const batches = await listShopStockBatches({ page: 1, pageSize: 50 });
    expect(batches.batches.filter((b) => b.report_date === '2026-11-08')).toHaveLength(1);
  });

  it('treats an identical re-upload (same content_hash) as a no-op', async () => {
    const before = await getShopStockSummary();
    const beforePoint = before.series.find((p) => p.report_date === '2026-11-08')!;
    const again = await uploadBuffer('2026-11-08', await mainBuffer());
    expect(again.noop).toBe(true);
    expect(again.replaced).toBe(false);

    const after = await getShopStockSummary();
    const afterPoint = after.series.find((p) => p.report_date === '2026-11-08')!;
    expect(afterPoint.store_count).toBe(beforePoint.store_count);
    expect(afterPoint.total_soh).toBeCloseTo(beforePoint.total_soh ?? 0, 6);
  });

  it('rejects moving a batch onto a date that already has one', async () => {
    const batches = await listShopStockBatches({ page: 1, pageSize: 50 });
    const target = batches.batches.find((b) => b.report_date === '2026-11-08')!;
    await expect(
      updateShopStockBatch(target.id, { reportDate: '2026-10-25' }),
    ).rejects.toBeInstanceOf(ShopStockDateConflictError);

    // 失敗後原本的日期不變
    const after = await getShopStockSummary();
    expect(after.series.some((p) => p.report_date === '2026-11-08')).toBe(true);
  });

  it('updates note and report_date (recomputing the display label)', async () => {
    const created = await upload('2026-12-06', [ROW_HA02]);
    const updated = await updateShopStockBatch(created.batch.id, { reportDate: '2026-12-13', note: '改期' });
    expect(updated!.report_date).toBe('2026-12-13');
    expect(updated!.week_label).toBe(deriveWeekLabel('2026-12-13'));
    expect(updated!.note).toBe('改期');
  });

  it('deletes a batch, cascading its snapshots', async () => {
    const created = await upload('2027-01-03', FIXTURE_MAIN);
    const deleted = await deleteShopStockBatch(created.batch.id);
    expect(deleted).not.toBeNull();
    expect(deleted!.reportDate).toBe('2027-01-03');
    expect(deleted!.deletedRows).toBe(3);
    expect(deleted!.deletedStores).toBe(3);

    const rows = await db.query<{ cnt: number }>(
      'SELECT count(*)::int AS cnt FROM shop_stock_snapshots WHERE batch_id = $1',
      [created.batch.id],
    );
    expect(rows.rows[0]!.cnt).toBe(0);
    expect(await deleteShopStockBatch(created.batch.id)).toBeNull();
  });

  it('raises a typed import error for a malformed file', async () => {
    await expect(
      upsertShopStockBatch({
        buffer: await buildNonStandardXlsx([ROW_HA02, ROW_HA02]),
        reportDate: '2027-02-07',
        reportKind: 'weekly',
        note: '',
        uploadedBy: 'tester',
        maxRows: 500,
      }),
    ).rejects.toBeInstanceOf(ShopStockImportError);
  });

  it('returns has_data = false for a store with no snapshots', async () => {
    const view = await getShopStockForStore('ZZ99');
    expect(view.has_data).toBe(false);
    expect(view.series).toEqual([]);
    // 公司線仍然提供（店舖可見全公司加權平均，但沒有其他店數據）
    expect(view.company_series.length).toBeGreaterThan(0);
  });

  it('accepts only the three canonical report_kind values', async () => {
    const monthly = await upload('2027-04-04', [ROW_HA02], { kind: 'month_end' });
    expect(monthly.batch.report_kind).toBe('month_end');

    const adhoc = await upload('2027-04-11', [ROW_HA02], { kind: 'ad_hoc' });
    expect(adhoc.batch.report_kind).toBe('ad_hoc');

    // service 對非法值回落 weekly（route 的 zod 已擋在前面）
    const fallback = await upload('2027-04-18', [ROW_HA02], { kind: 'monthly' });
    expect(fallback.batch.report_kind).toBe('weekly');
  });

  it('keeps new stores out of the ranking when the previous period did not include them', async () => {
    // 上一期（2027-04-18）只有 HA02；N001 是新店，首期存貨比率 90% 會霸佔榜首
    const fixture = [
      makeRow({
        Shop: 'HA02 - 駱克',
        'Site Code': 'HA02',
        'Excess Stock Value (P90D 0 Sales)': 100000,
        'Shop Stock Value (CM)': 1000000,
      }),
      makeRow({
        Shop: 'N001 - 新店',
        'Site Code': 'N001',
        'Excess Stock Value (P90D 0 Sales)': 900000,
        'Shop Stock Value (CM)': 1000000,
      }),
      totalRow(2000000, 1000000),
      BLANK_ROW,
      FOOTER_ROW,
    ];
    await upload('2027-05-09', fixture);

    const week = await getShopStockWeek('2027-05-09');
    const ha02 = week!.rows.find((r) => r.site_code === 'HA02')!;
    const newStore = week!.rows.find((r) => r.site_code === 'N001')!;

    expect(ha02.is_new).toBe(false);
    expect(newStore.is_new).toBe(true);
    // 新店不取名次，但比率仍然計出
    expect(newStore.rank).toBeNull();
    expect(newStore.ratio).toBeCloseTo(0.9, 8);
    expect(ha02.rank).toBe(1);
    // 可比較的店舖排前面，新店排最後
    expect(week!.rows[0]!.site_code).toBe('HA02');
    expect(week!.rows[week!.rows.length - 1]!.site_code).toBe('N001');
    // 但仍計入全公司合計：Σexcess 1,000,000 / ΣSOH 2,000,000
    expect(week!.totals.store_count).toBe(2);
    expect(week!.totals.ratio).toBeCloseTo(0.5, 10);
  });

  it('excludes shops the report itself flags as NEW STORE, even with a single period', async () => {
    // 只有一期資料時沒有「上一期」可比，但報表 Shop Type 已標明新店 → 仍不參與排名。
    // 日期刻意早於其他測試，令 previousReportDate 為 null。
    const fixture = [
      makeRow({
        Shop: 'HA02 - 駱克',
        'Site Code': 'HA02',
        'Shop Type': 'EXISTING',
        'Excess Stock Value (P90D 0 Sales)': 100000,
        'Shop Stock Value (CM)': 1000000,
      }),
      makeRow({
        Shop: 'HBB3 - 帝國中心 2',
        'Site Code': 'HBB3',
        'Shop Type': 'NEW STORE',
        'Excess Stock Value (P90D 0 Sales)': 522900,
        'Shop Stock Value (CM)': 1000000,
      }),
    ];
    await upload('2026-01-04', fixture);

    const week = await getShopStockWeek('2026-01-04');
    expect(week!.prev_report_date).toBeNull();

    const existing = week!.rows.find((r) => r.site_code === 'HA02')!;
    const newStore = week!.rows.find((r) => r.site_code === 'HBB3')!;

    expect(newStore.is_new).toBe(true);
    expect(newStore.is_new_store).toBe(true);
    expect(newStore.new_reason).toBe('new_store');
    expect(newStore.rank).toBeNull();

    expect(existing.is_new).toBe(false);
    expect(existing.new_reason).toBeNull();
    expect(existing.rank).toBe(1);

    // 新店排可比較店舖之後
    expect(week!.rows.map((r) => r.site_code)).toEqual(['HA02', 'HBB3']);
    // 但仍計入全公司合計
    expect(week!.totals.store_count).toBe(2);
    expect(week!.totals.ratio).toBeCloseTo(622900 / 2000000, 10);
  });

  it('stops treating a shop as new once it has been in our data longer than the grace period', async () => {
    // 上游的 Shop Type 長期不改（開了半年仍寫 NEW STORE）。觀察期一過，改由系統自己的歷史決定。
    const shop = (excess: number) =>
      makeRow({
        Shop: 'HBX1 - 觀察期測試店',
        'Site Code': 'HBX1',
        'Shop Type': 'NEW STORE',
        'Excess Stock Value (P90D 0 Sales)': excess,
        'Shop Stock Value (CM)': 1000000,
      });
    const existing = makeRow({
      Shop: 'HA02 - 駱克',
      'Site Code': 'HA02',
      'Shop Type': 'EXISTING',
      'Excess Stock Value (P90D 0 Sales)': 100000,
      'Shop Stock Value (CM)': 1000000,
    });

    await upload('2027-08-01', [existing, shop(522900)]);
    const firstWeek = await getShopStockWeek('2027-08-01');
    const atFirst = firstWeek!.rows.find((r) => r.site_code === 'HBX1')!;
    // 上期沒有它 → 仍視為新店（旗標與觀察期同時成立，優先歸類為 new_store）
    expect(atFirst.is_new).toBe(true);
    expect(atFirst.new_reason).toBe('new_store');

    // 92 日後（> 90 天觀察期），旗標仍是 NEW STORE，但系統已認識它
    await upload('2027-11-01', [existing, shop(400000)]);
    const laterWeek = await getShopStockWeek('2027-11-01');
    const atLater = laterWeek!.rows.find((r) => r.site_code === 'HBX1')!;

    expect(atLater.first_seen).toBe('2027-08-01');
    expect(atLater.is_new).toBe(false);
    expect(atLater.new_reason).toBeNull();
    // 旗標本身仍然保留，方便審計（只是不再影響排名）
    expect(atLater.is_new_store).toBe(true);
    expect(atLater.rank).not.toBeNull();
    expect(laterWeek!.new_store_grace_days).toBe(90);
  });

  it('keeps invalid RF values as null while preserving a real zero', async () => {
    const fixture = [
      makeRow({
        Shop: 'HA02 - 駱克',
        'Site Code': 'HA02',
        'No. of RF SKU': 'N/A',
        'Excess Stock Value (P90D 0 Sales)': 100000,
        'Shop Stock Value (CM)': 1000000,
      }),
      makeRow({
        Shop: 'HD09 - 新威尼斯人',
        'Site Code': 'HD09',
        'No. of RF SKU': -5,
        'Excess Stock Value (P90D 0 Sales)': 50000,
        'Shop Stock Value (CM)': 1000000,
      }),
      makeRow({
        Shop: 'HC71 - 東涌',
        'Site Code': 'HC71',
        'No. of RF SKU': '0',
        'Excess Stock Value (P90D 0 Sales)': 500,
        'Shop Stock Value (CM)': 1000000,
      }),
    ];
    await upload('2025-12-07', fixture);

    const summary = await getShopStockSummary({ from: '2025-12-07', to: '2025-12-07' });
    expect(summary.series).toHaveLength(1);
    expect(summary.series[0]!.total_rf_sku).toBe(0);
    expect(summary.series[0]!.rf_store_count).toBe(1);

    const week = await getShopStockWeek('2025-12-07');
    expect(week!.rows.find((r) => r.site_code === 'HA02')!.rf_sku_count).toBeNull();
    expect(week!.rows.find((r) => r.site_code === 'HD09')!.rf_sku_count).toBeNull();
    expect(week!.rows.find((r) => r.site_code === 'HC71')!.rf_sku_count).toBe(0);
    expect(week!.totals.total_rf_sku).toBe(0);
    expect(week!.totals.rf_store_count).toBe(1);
    // 這個夾具整批沒有 No. of SKU Carry 欄 → ΣCarry = 0 間店 → 合計 null → 比率回 null，不是 0%
    expect(summary.series[0]!.total_sku_carry).toBeNull();
    expect(summary.series[0]!.ovs_carry_ratio).toBeNull();
    expect(week!.totals.ovs_carry_ratio).toBeNull();
    expect(week!.rows.find((r) => r.site_code === 'HA02')!.ovs_carry_ratio).toBeNull();
    expect(week!.rows.find((r) => r.site_code === 'HC71')!.ovs_carry_ratio).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Routes：認證與數據隔離
// ---------------------------------------------------------------------------

describe('shopStock routes', () => {
  it('rejects anonymous admin requests', async () => {
    for (const url of [
      '/api/admin/stock/summary',
      '/api/admin/stock/summary/export?months=12',
      '/api/admin/stock/stores/HA02/summary',
      '/api/admin/stock/weeks/2026-10-25',
      '/api/admin/stock/weeks/2026-10-25/export',
      '/api/admin/stock/mtd/export?report_date=2026-10-25&metric=value',
      '/api/admin/stock/rf/export?months=12',
      '/api/admin/stock/batches',
    ]) {
      const res = await request(app).get(url);
      expect(res.status).toBe(401);
    }
  });

  it('rejects anonymous portal requests', async () => {
    const res = await request(app).get('/api/portal/stock/summary');
    expect(res.status).toBe(401);
    const exportRes = await request(app).get('/api/portal/stock/summary/export');
    expect(exportRes.status).toBe(401);
  });

  it('returns 200 with has_data = false (not 404) for a store without snapshots', async () => {
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO portal_users (username, role, site_code, password_hash)
       VALUES ('store-zz99', 'store', 'ZZ99', 'x') RETURNING id`,
    );
    const session = await createPortalSession(inserted.rows[0]!.id);
    const res = await request(app)
      .get('/api/portal/stock/summary')
      .set('Cookie', [`portal_session=${session.token}`]);
    expect(res.status).toBe(200);
    expect(res.body.has_data).toBe(false);
  });

  it('ignores a site_code passed via query string and only returns the signed-in store', async () => {
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO portal_users (username, role, site_code, password_hash)
       VALUES ('store-ha02', 'store', 'HA02', 'x') RETURNING id`,
    );
    const session = await createPortalSession(inserted.rows[0]!.id);
    const res = await request(app)
      .get('/api/portal/stock/summary?site_code=HD09')
      .set('Cookie', [`portal_session=${session.token}`]);

    expect(res.status).toBe(200);
    expect(res.body.site_code).toBe('HA02');
    expect(res.body.has_data).toBe(true);
    // 只會見到 HA02 自己的數字
    const latest = res.body.series[res.body.series.length - 1] as { excess_value_0sale: number | null };
    expect(latest.excess_value_0sale).not.toBeCloseTo(59999.75, 2);
    // 回應內容不得出現其他店號或別店金額
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('HD09');
    expect(raw).not.toContain('59999.75');
  });

  it('rejects a malformed report date on the week detail route', async () => {
    const res = await request(app).get('/api/admin/stock/weeks/2026-1-5');
    // 未登入先 401；登入後才是 400，所以這裡只驗證不是 200 的路徑不漏資料
    expect([400, 401]).toContain(res.status);
  });

  /** 取（or 建）某間店嘅 portal session；同一 site_code 只可以有一個 store 帳戶 */
  async function storeSessionFor(siteCode: string) {
    const found = await db.query<{ id: string }>(
      `SELECT id FROM portal_users WHERE role = 'store' AND site_code = $1 LIMIT 1`,
      [siteCode],
    );
    let userId = found.rows[0]?.id;
    if (!userId) {
      const inserted = await db.query<{ id: string }>(
        `INSERT INTO portal_users (username, role, site_code, password_hash)
         VALUES ($1, 'store', $2, 'x') RETURNING id`,
        [`store-export-${siteCode}-${Date.now()}`, siteCode],
      );
      userId = inserted.rows[0]!.id;
    }
    return createPortalSession(userId);
  }

  it('exports only the signed-in store own rows to the store portal', async () => {
    const session = await storeSessionFor('HA02');
    const res = await request(app)
      .get('/api/portal/stock/summary/export?site_code=HD09')
      .set('Cookie', [`portal_session=${session.token}`])
      .buffer(true)
      .parse((response, cb) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => cb(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(String(res.headers['content-disposition'])).toMatch(/filename="Stock_Trend_HA02_\d{8}\.xlsx"/);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(res.body as never);
    expect(workbook.worksheets.map((w) => w.name)).toEqual(['本店走勢', '匯出說明']);
    // 只可以見到自己店嘅數字，唔可以漏到 HD09
    const raw = JSON.stringify(workbook.model).replace(/\\"/g, '"');
    expect(raw).not.toContain('HD09');
    expect(raw).not.toContain('59999.75');

    // ⚠️ 金額唔可以外流：自己店嘅店舖存貨值 / 不良存貨值都唔應該出現喺檔案內
    const forbidden = new Set([1000000, 100000.25, 3000000, 59999.75]);
    const leaked: number[] = [];
    for (const ws of workbook.worksheets) {
      ws.eachRow((row) => {
        row.eachCell((cell) => {
          if (typeof cell.value === 'number' && forbidden.has(cell.value)) leaked.push(cell.value);
        });
      });
    }
    expect(leaked).toEqual([]);

    // 表頭亦唔可以有金額欄
    const headers: string[] = [];
    workbook.getWorksheet('本店走勢')!.getRow(1).eachCell((cell) => {
      headers.push(String(cell.value ?? ''));
    });
    expect(headers.join('|')).not.toContain('店舖存貨值');
    expect(headers.join('|')).not.toContain('不良存貨值');
  });

  it('returns 404 for the store export when the store has no stock data', async () => {
    const session = await storeSessionFor('ZZ99');
    const res = await request(app)
      .get('/api/portal/stock/summary/export')
      .set('Cookie', [`portal_session=${session.token}`]);
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// 已登入管理員：multipart 上載與批次管理（CSRF + zod + limiter 全鏈路）
// ---------------------------------------------------------------------------

/** 登入管理員並取得可用於寫入請求的 cookie / CSRF 標頭 */
async function adminSession(): Promise<{ cookie: string[]; csrf: string }> {
  const seeded = await request(app).get('/api/csrf');
  const csrf = String((seeded.body as { token?: string }).token ?? '');
  const cookie = (seeded.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
  const login = await request(app)
    .post('/api/admin/login')
    .set('Cookie', cookie)
    .set('x-csrf-token', csrf)
    .send({ username: config.adminUsername, password: config.adminPassword });
  expect(login.status).toBe(200);
  const sessionCookie = (login.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
  return { cookie: [...cookie, ...sessionCookie], csrf };
}

describe.skipIf(!config.adminPassword)('shopStock admin routes (logged in)', () => {
  let session: { cookie: string[]; csrf: string };

  beforeAll(async () => {
    session = await adminSession();
  });

  async function uploadVia(
    format: 'nonstandard' | 'exceljs',
    date: string,
    rows: CellValue[][],
    kind = 'weekly',
  ) {
    let buffer: Buffer;
    if (format === 'nonstandard') {
      buffer = await buildNonStandardXlsx(rows);
    } else {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Export');
      sheet.addRow(HEADERS as unknown as string[]);
      for (const row of rows) sheet.addRow(row as unknown as (string | number | null)[]);
      buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    }
    return request(app)
      .post('/api/admin/stock/batches')
      .set('Cookie', session.cookie)
      .set('x-csrf-token', session.csrf)
      .field('report_date', date)
      .field('report_kind', kind)
      .field('note', 'route test')
      .attach('file', buffer, {
        filename: 'By Shop_test.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
  }

  it('creates a batch from a multipart upload, then replaces it on the same date', async () => {
    const created = await uploadVia('nonstandard', '2027-03-07', [ROW_HA02, ROW_HD09]);
    expect(created.status).toBe(201);
    expect(created.body.ok).toBe(true);
    expect(created.body.batch.report_date).toBe('2027-03-07');
    expect(created.body.batch.row_count).toBe(2);
    expect(created.body.replaced).toBe(false);
    expect(created.body.skipped).toEqual({ total: 0, blank: 0, footer: 0 });
    // HA02 / HD09 已在門店主檔，HC71 未在本夾具出現
    expect(created.body.unknown_sites).toEqual([]);

    const replaced = await uploadVia('exceljs', '2027-03-07', [ROW_HA02]);
    expect(replaced.status).toBe(200);
    expect(replaced.body.replaced).toBe(true);
    expect(replaced.body.batch.id).not.toBe(created.body.batch.id);
    expect(replaced.body.replaced_batch_id).toBe(created.body.batch.id);
    expect(replaced.body.batch.row_count).toBe(1);
  });

  it('lists batches with both batches and rows keys', async () => {
    const res = await request(app)
      .get('/api/admin/stock/batches?page=1&size=5')
      .set('Cookie', session.cookie);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.rows)).toBe(true);
    expect(res.body.rows).toEqual(res.body.batches);
    expect(res.body.page_size).toBe(5);
  });

  it('returns 409 DATE_CONFLICT when moving a batch onto a taken date', async () => {
    await uploadVia('nonstandard', '2027-03-14', [ROW_HA02]);
    const list = await request(app)
      .get('/api/admin/stock/batches?page=1&size=50')
      .set('Cookie', session.cookie);
    const target = (list.body.batches as Array<{ id: string; report_date: string }>).find(
      (b) => b.report_date === '2027-03-07',
    )!;
    const res = await request(app)
      .put(`/api/admin/stock/batches/${target.id}`)
      .set('Cookie', session.cookie)
      .set('x-csrf-token', session.csrf)
      .send({ report_date: '2027-03-14' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('DATE_CONFLICT');
  });

  it('serves the summary and the week detail to a logged-in admin', async () => {
    const summary = await request(app).get('/api/admin/stock/summary').set('Cookie', session.cookie);
    expect(summary.status).toBe(200);
    expect(Array.isArray(summary.body.series)).toBe(true);
    const groupTrend = summary.body.group_trend as {
      total: { points: unknown[] };
      nature: unknown[];
      om: unknown[];
    };
    expect(groupTrend.total.points.length).toBe(summary.body.series.length);
    expect(groupTrend.nature.length).toBeGreaterThan(0);
    expect(groupTrend.om.length).toBeGreaterThan(0);

    const week = await request(app)
      .get('/api/admin/stock/weeks/2027-03-07')
      .set('Cookie', session.cookie);
    expect(week.status).toBe(200);
    expect(week.body.report_date).toBe('2027-03-07');
    expect(week.body.totals.store_count).toBe(1);
    // 每店明細表要靠這三欄顯示「店舖 / OM / Shop Nature」，缺一欄前端就會空白
    const detailRow = (week.body.rows as Array<Record<string, unknown>>)[0]!;
    expect(detailRow.shop).toBe('HA02 - 駱克');
    expect(detailRow.om).toBe('IVY');
    expect(detailRow.shop_nature).toBe('Local');
    // 明細表 / Top 15 需要「不良存貨 SKU 佔店內貨品比率」（HA02: 5 ÷ 2000）
    expect(detailRow.rf_sku_count).toBe(1234);
    expect(Number(detailRow.ovs_carry_ratio)).toBeCloseTo(5 / 2000, 12);
    expect(Number((week.body.totals as Record<string, unknown>).ovs_carry_ratio)).toBeCloseTo(5 / 2000, 12);

    const badDate = await request(app)
      .get('/api/admin/stock/weeks/2027-3-7')
      .set('Cookie', session.cookie);
    expect(badDate.status).toBe(400);

    const missing = await request(app)
      .get('/api/admin/stock/weeks/2019-01-06')
      .set('Cookie', session.cookie);
    expect(missing.status).toBe(404);
  });

  it('serves one store trend to an admin for the chart selector', async () => {
    const res = await request(app)
      .get('/api/admin/stock/stores/ha02/summary')
      .set('Cookie', session.cookie);
    expect(res.status).toBe(200);
    expect(res.body.site_code).toBe('HA02');
    expect(res.body.has_data).toBe(true);
    expect(Array.isArray(res.body.series)).toBe(true);
    expect(res.body.series.length).toBeGreaterThan(0);
    expect(Array.isArray(res.body.company_series)).toBe(true);
    // 單店 response 只應有自己店號，不應洩漏其他店
    expect(JSON.stringify(res.body)).not.toContain('HD09');
  });

  it('deletes a batch through the route and reports the deleted counts', async () => {
    const list = await request(app)
      .get('/api/admin/stock/batches?page=1&size=50')
      .set('Cookie', session.cookie);
    const target = (list.body.batches as Array<{ id: string; report_date: string }>).find(
      (b) => b.report_date === '2027-03-14',
    )!;
    const res = await request(app)
      .delete(`/api/admin/stock/batches/${target.id}`)
      .set('Cookie', session.cookie)
      .set('x-csrf-token', session.csrf);
    expect(res.status).toBe(200);
    expect(res.body.deleted_rows).toBe(1);
    expect(res.body.deleted_stores).toBe(1);
  });

  it('accepts the month_end value used by the admin form and rejects aliases', async () => {
    const ok = await uploadVia('nonstandard', '2027-03-21', [ROW_HA02], 'month_end');
    expect(ok.status).toBe(201);
    expect(ok.body.batch.report_kind).toBe('month_end');

    const alias = await uploadVia('nonstandard', '2027-03-28', [ROW_HA02], 'monthly');
    expect(alias.status).toBe(400);
  });

  it('reports the replaced batch id on a same-date re-upload', async () => {
    const created = await uploadVia('nonstandard', '2027-05-02', [ROW_HA02]);
    expect(created.status).toBe(201);
    const replaced = await uploadVia('exceljs', '2027-05-02', [ROW_HA02, ROW_HD09]);
    expect(replaced.status).toBe(200);
    expect(replaced.body.replaced).toBe(true);
    expect(replaced.body.batch.id).not.toBe(created.body.batch.id);
    expect(replaced.body.replaced_batch_id).toBe(created.body.batch.id);
  });

  it('rejects an upload without a report_date', async () => {
    const buffer = await buildNonStandardXlsx([ROW_HA02]);
    const res = await request(app)
      .post('/api/admin/stock/batches')
      .set('Cookie', session.cookie)
      .set('x-csrf-token', session.csrf)
      .field('note', 'no date')
      .attach('file', buffer, {
        filename: 'By Shop_test.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
    expect(res.status).toBe(400);
  });

  it('exports the trend chart as an xlsx with detail / PPT / info sheets', async () => {
    const res = await request(app)
      .get('/api/admin/stock/summary/export?months=24')
      .set('Cookie', session.cookie)
      .buffer(true)
      .parse((response, cb) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => cb(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(String(res.headers['content-disposition'])).toMatch(/filename="Shop_Stock_Ratio_24M_\d{8}\.xlsx"/);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(res.body as never);
    expect(workbook.worksheets.map((w) => w.name)).toEqual(['佔比趨勢', 'PPT 圖表用', '匯出說明']);

    const detail = workbook.getWorksheet('佔比趨勢')!;
    const headers: string[] = [];
    detail.getRow(1).eachCell((cell, col) => { headers[col - 1] = String(cell.value ?? ''); });
    expect(headers[0]).toBe('期別');
    expect(headers[7]).toBe('不良存貨佔比');
    expect(headers[17]).toBe('不良存貨SKU÷SKU Carry');
    expect(detail.getColumn(18).numFmt).toBe('0.0%');

    // 日期以文字輸出（避免 Excel 依地區設定改寫），比率保留小數 + 百分比格式
    const firstDataRow = detail.getRow(2);
    const dates: string[] = [];
    detail.eachRow((row, rowNumber) => {
      if (rowNumber > 1) dates.push(String(row.getCell(1).value ?? ''));
    });
    expect(dates.length).toBeGreaterThan(0);
    expect(dates.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))).toBe(true);
    expect(detail.getColumn(8).numFmt).toBe('0.0%');
    const ratioCell = firstDataRow.getCell(8).value;
    if (ratioCell !== null && ratioCell !== '') {
      expect(Number(ratioCell)).toBeGreaterThanOrEqual(0);
    }

    // PPT 圖表用只有兩欄，數值與明細一致
    const chartSheet = workbook.getWorksheet('PPT 圖表用')!;
    expect(chartSheet.getCell(1, 1).value).toBe('期別');
    expect(chartSheet.getCell(1, 2).value).toBe('不良存貨佔比');
    expect(chartSheet.getCell(2, 1).value).toBe(firstDataRow.getCell(1).value);
    expect(chartSheet.getCell(2, 2).value).toBe(firstDataRow.getCell(8).value);
    expect(chartSheet.getColumn(2).numFmt).toBe('0.0%');
  });

  it('rejects an invalid export period', async () => {
    const res = await request(app)
      .get('/api/admin/stock/summary/export?months=0')
      .set('Cookie', session.cookie);
    expect(res.status).toBe(400);
  });

  async function getBinary(url: string) {
    return request(app)
      .get(url)
      .set('Cookie', session.cookie)
      .buffer(true)
      .parse((response, cb) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => cb(null, Buffer.concat(chunks)));
      });
  }

  it('exports the per-shop detail of one period as an xlsx', async () => {
    const res = await getBinary('/api/admin/stock/weeks/2026-10-25/export');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(String(res.headers['content-disposition'])).toMatch(/filename="Shop_Stock_Detail_2026-10-25_\d{8}\.xlsx"/);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(res.body as never);
    expect(workbook.worksheets.map((w) => w.name)).toEqual(['每店明細', '匯出說明']);

    const sheet = workbook.getWorksheet('每店明細')!;
    expect(sheet.getRow(1).getCell(1).value).toBe('排名');
    expect(sheet.getRow(1).getCell(2).value).toBe('Site');
    expect(sheet.getRow(1).getCell(8).value).toBe('不良存貨 SKU ÷ 店內貨品');
    expect(sheet.getRow(1).getCell(11).value).toBe('不良存貨佔比');
    expect(sheet.getColumn(11).numFmt).toBe('0.0%');
    // 2026-10-25 一期三間店（HA02 / HD09 / HC71）
    expect(sheet.actualRowCount).toBe(4);
    const sites: string[] = [];
    sheet.eachRow((row, n) => { if (n > 1) sites.push(String(row.getCell(2).value ?? '')); });
    expect(sites.sort()).toEqual(['HA02', 'HC71', 'HD09']);
  });

  it('applies the on-screen search filter to the detail export', async () => {
    const res = await getBinary('/api/admin/stock/weeks/2026-10-25/export?q=HA02&sort=ratio_desc');
    expect(res.status).toBe(200);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(res.body as never);
    const sheet = workbook.getWorksheet('每店明細')!;
    expect(sheet.actualRowCount).toBe(2); // 表頭 + 一間店
    expect(sheet.getCell(2, 2).value).toBe('HA02');
  });

  it('exports the MTD ranking with both metrics and all filtered shops', async () => {
    const res = await getBinary('/api/admin/stock/mtd/export?report_date=2026-10-25&metric=value');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(String(res.headers['content-disposition'])).toMatch(/filename="Shop_Stock_MTD_Rank_2026-10-25_value_\d{8}\.xlsx"/);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(res.body as never);
    expect(workbook.worksheets.map((w) => w.name)).toEqual(['MTD 排行榜', '匯出說明']);

    const sheet = workbook.getWorksheet('MTD 排行榜')!;
    expect(sheet.getRow(1).getCell(1).value).toBe('名次（現行口徑）');
    expect(sheet.getRow(1).getCell(6).value).toBe('不良 SKU 佔比');
    expect(sheet.getRow(1).getCell(10).value).toBe('不良存貨值佔比');
    expect(sheet.actualRowCount).toBe(4); // 表頭 + 三間店（包括新店）
    const sites: string[] = [];
    sheet.eachRow((row, n) => { if (n > 1) sites.push(String(row.getCell(2).value ?? '')); });
    expect(sites.sort()).toEqual(['HA02', 'HC71', 'HD09']);

    const filtered = await getBinary('/api/admin/stock/mtd/export?report_date=2026-10-25&metric=value&om=WINDY');
    expect(filtered.status).toBe(200);
    const filteredBook = new ExcelJS.Workbook();
    await filteredBook.xlsx.load(filtered.body as never);
    expect(filteredBook.getWorksheet('MTD 排行榜')!.actualRowCount).toBe(2); // 表頭 + HD09
  });

  it('rejects an invalid date on the MTD ranking export', async () => {
    const res = await request(app)
      .get('/api/admin/stock/mtd/export?report_date=2026-10-25x')
      .set('Cookie', session.cookie);
    expect(res.status).toBe(400);
  });

  it('exports the RF SKU dashboard as an xlsx with the trend and both rankings', async () => {
    const res = await getBinary('/api/admin/stock/rf/export?months=12');
    expect(res.status).toBe(200);
    expect(String(res.headers['content-disposition'])).toMatch(/filename="Shop_Stock_RF_SKU_12M_\d{8}\.xlsx"/);

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(res.body as never);
    expect(workbook.worksheets.map((w) => w.name)).toEqual([
      'RF SKU 走勢',
      'RF SKU 店舖排名',
      '不良÷店內貨品 排名',
      '匯出說明',
    ]);
    expect(workbook.getWorksheet('RF SKU 走勢')!.getRow(1).getCell(4).value).toBe('RF SKU 合計');
    expect(workbook.getWorksheet('RF SKU 店舖排名')!.getRow(1).getCell(6).value).toBe('RF SKU');
    expect(workbook.getWorksheet('不良÷店內貨品 排名')!.getRow(1).getCell(8).value).toBe('不良存貨 SKU ÷ 店內貨品');
  });

  it('rejects an invalid export period on the RF export', async () => {
    const res = await request(app)
      .get('/api/admin/stock/rf/export?months=99')
      .set('Cookie', session.cookie);
    expect(res.status).toBe(400);
  });

  it('uploads a d_item batch on the same report_date without overwriting p90d_0sales and computes D item ratio', async () => {
    // 2026-10-25 已有 FIXTURE_MAIN：HA02 SOH=1,000,000、HD09 SOH=3,000,000、HC71 SOH=0（合計 4,000,000）
    const dItemBuf = await buildNonStandardXlsx([
      makeRow({
        Shop: 'HA02 - 駱克',
        'Site Code': 'HA02',
        'Shop Stock Qty (CM)': 5000,
        'Shop Stock Value (CM)': 200000, // 200,000 / 1,000,000 = 20%
        'Shop Turnday (90D COGS)': 100, // daily COGS = 2,000
      }),
      makeRow({
        Shop: 'HD09 - 新威尼斯人',
        'Site Code': 'HD09',
        'Shop Stock Qty (CM)': 9000,
        'Shop Stock Value (CM)': 450000, // 450,000 / 3,000,000 = 15%
        'Shop Turnday (90D COGS)': 150, // daily COGS = 3,000
      }),
      totalRow(650000, 10000),
      BLANK_ROW,
      FOOTER_ROW,
    ]);
    const res = await request(app)
      .post('/api/admin/stock/batches')
      .set('Cookie', session.cookie)
      .set('x-csrf-token', session.csrf)
      .field('report_date', '2026-10-25')
      .field('report_kind', 'weekly')
      .field('data_category', 'd_item')
      .field('note', 'D item test')
      .attach('file', dItemBuf, {
        filename: 'By Shop_DItem_25Oct2026.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
    expect(res.status).toBe(201);
    expect(res.body.batch.data_category).toBe('d_item');
    expect(res.body.replaced).toBe(false);

    // 非法 data_category 應回 400
    const bad = await request(app)
      .post('/api/admin/stock/batches')
      .set('Cookie', session.cookie)
      .set('x-csrf-token', session.csrf)
      .field('report_date', '2026-10-25')
      .field('data_category', 'invalid_cat')
      .attach('file', dItemBuf, {
        filename: 'bad.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
    expect(bad.status).toBe(400);

    // Summary：2026-10-25 有 D item（weighted ratio = 650000 / 4000000 = 0.1625；weighted turnday = 650000 / (2000+3000) = 130）
    const sumRes = await request(app)
      .get('/api/admin/stock/summary')
      .set('Cookie', session.cookie);
    expect(sumRes.status).toBe(200);
    const pt = sumRes.body.series.find((p: { report_date: string }) => p.report_date === '2026-10-25');
    expect(pt.has_d_item).toBe(true);
    expect(pt.total_d_item_qty).toBeCloseTo(14000, 6);
    expect(pt.total_d_item_value).toBeCloseTo(650000, 6);
    expect(pt.d_item_turnday).toBeCloseTo(130, 6);
    expect(pt.d_item_ratio).toBeCloseTo(650000 / 4000000, 6);

    // Week detail：各店 D item 件數、存貨值、佔比及 Turnday 正確，且不影響原本不良存貨值
    const weekRes = await request(app)
      .get('/api/admin/stock/weeks/2026-10-25')
      .set('Cookie', session.cookie);
    expect(weekRes.status).toBe(200);
    expect(weekRes.body.totals.has_d_item).toBe(true);
    expect(weekRes.body.totals.total_d_item_qty).toBeCloseTo(14000, 6);
    expect(weekRes.body.totals.total_d_item_value).toBeCloseTo(650000, 6);
    expect(weekRes.body.totals.d_item_turnday).toBeCloseTo(130, 6);
    const ha02 = weekRes.body.rows.find((r: { site_code: string }) => r.site_code === 'HA02');
    const hd09 = weekRes.body.rows.find((r: { site_code: string }) => r.site_code === 'HD09');
    expect(ha02.d_item_qty).toBeCloseTo(5000, 6);
    expect(ha02.d_item_value).toBeCloseTo(200000, 6);
    expect(ha02.d_item_ratio).toBeCloseTo(0.2, 6);
    expect(ha02.d_item_turnday).toBeCloseTo(100, 6);
    expect(hd09.d_item_qty).toBeCloseTo(9000, 6);
    expect(hd09.d_item_value).toBeCloseTo(450000, 6);
    expect(hd09.d_item_ratio).toBeCloseTo(0.15, 6);
    expect(hd09.d_item_turnday).toBeCloseTo(150, 6);

    // Store summary：HA02 看到自己的 D item 佔比 20%、件數 5000、Turnday 100
    const storeRes = await request(app)
      .get('/api/admin/stock/stores/HA02/summary')
      .set('Cookie', session.cookie);
    expect(storeRes.status).toBe(200);
    const storePt = storeRes.body.series.find((p: { report_date: string }) => p.report_date === '2026-10-25');
    expect(storePt.d_item_qty).toBeCloseTo(5000, 6);
    expect(storePt.d_item_ratio).toBeCloseTo(0.2, 6);
    expect(storePt.d_item_turnday).toBeCloseTo(100, 6);

    // MTD ranking export 支援 metric=d_item
    const mtdRes = await getBinary('/api/admin/stock/mtd/export?report_date=2026-10-25&metric=d_item');
    expect(mtdRes.status).toBe(200);
    const mtdBook = new ExcelJS.Workbook();
    await mtdBook.xlsx.load(mtdRes.body as never);
    expect(mtdBook.getWorksheet('MTD 排行榜')!.getRow(1).getCell(16).value).toBe('D item 佔比');

    // 中間夾住未上載 D item 的週更期（2026-11-01），再到 2026-11-30 上載 D item：
    // 與上期（d_item_delta_pt / d_item_wow_delta_pt）應比對 2026-10-25（上一期有 D item），唔會變 null
    const novMainBuf = await buildNonStandardXlsx([
      makeRow({ Shop: 'HA02 - 駱克', 'Site Code': 'HA02', 'Shop Stock Value (CM)': 1000000 }),
      makeRow({ Shop: 'HD09 - 新威尼斯人', 'Site Code': 'HD09', 'Shop Stock Value (CM)': 3000000 }),
      totalRow(4000000, 100000),
    ]);
    await request(app)
      .post('/api/admin/stock/batches')
      .set('Cookie', session.cookie)
      .set('x-csrf-token', session.csrf)
      .field('report_date', '2026-11-30')
      .field('report_kind', 'month_end')
      .field('data_category', 'p90d_0sales')
      .attach('file', novMainBuf, {
        filename: 'By Shop_30Nov2026.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
    const novDItemBuf = await buildNonStandardXlsx([
      makeRow({ Shop: 'HA02 - 駱克', 'Site Code': 'HA02', 'Shop Stock Value (CM)': 250000 }), // 25% vs 20% = +5.00pt
      makeRow({ Shop: 'HD09 - 新威尼斯人', 'Site Code': 'HD09', 'Shop Stock Value (CM)': 360000 }), // 12% vs 15% = -3.00pt
      totalRow(610000, 10000),
    ]);
    await request(app)
      .post('/api/admin/stock/batches')
      .set('Cookie', session.cookie)
      .set('x-csrf-token', session.csrf)
      .field('report_date', '2026-11-30')
      .field('report_kind', 'month_end')
      .field('data_category', 'd_item')
      .attach('file', novDItemBuf, {
        filename: 'By Shop_DItem_30Nov2026.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });

    const novWeek = await request(app)
      .get('/api/admin/stock/weeks/2026-11-30')
      .set('Cookie', session.cookie);
    expect(novWeek.status).toBe(200);
    const novHa02 = novWeek.body.rows.find((r: { site_code: string }) => r.site_code === 'HA02');
    const novHd09 = novWeek.body.rows.find((r: { site_code: string }) => r.site_code === 'HD09');
    expect(novHa02.d_item_delta_pt).toBeCloseTo(5, 4);
    expect(novHd09.d_item_delta_pt).toBeCloseTo(-3, 4);

    const novSum = await request(app)
      .get('/api/admin/stock/summary')
      .set('Cookie', session.cookie);
    expect(novSum.status).toBe(200);
    const novPt = novSum.body.series.find((p: { report_date: string }) => p.report_date === '2026-11-30');
    // (610000/4000000 - 650000/4000000) * 100 = -1.00pt
    expect(novPt.d_item_wow_delta_pt).toBeCloseTo(-1, 4);
  });

  it('supports Apple to Apple (same_store=1) summary and export excluding newly added stores', async () => {
    const p1 = await buildNonStandardXlsx([
      makeRow({
        Shop: 'HA02 - 駱克',
        'Site Code': 'HA02',
        'Shop Stock Value (CM)': 1000000,
        'Excess Stock Value (P90D 0 Sales)': 100000, // 10%
        'No. of SKU Carry': 1000,
        'No. of Overstock SKU (P90D 0 Sales)': 100, // 10%
        'No. of RF SKU': 500,
      }),
      makeRow({
        Shop: 'HD09 - 新威尼斯人',
        'Site Code': 'HD09',
        'Shop Stock Value (CM)': 1000000,
        'Excess Stock Value (P90D 0 Sales)': 200000, // 20%
        'No. of SKU Carry': 1000,
        'No. of Overstock SKU (P90D 0 Sales)': 200, // 20%
        'No. of RF SKU': 600,
      }),
      totalRow(2000000, 300000),
    ]);
    const p2 = await buildNonStandardXlsx([
      makeRow({
        Shop: 'HA02 - 駱克',
        'Site Code': 'HA02',
        'Shop Stock Value (CM)': 1000000,
        'Excess Stock Value (P90D 0 Sales)': 100000,
        'No. of SKU Carry': 1000,
        'No. of Overstock SKU (P90D 0 Sales)': 100,
        'No. of RF SKU': 500,
      }),
      makeRow({
        Shop: 'HD09 - 新威尼斯人',
        'Site Code': 'HD09',
        'Shop Stock Value (CM)': 1000000,
        'Excess Stock Value (P90D 0 Sales)': 200000,
        'No. of SKU Carry': 1000,
        'No. of Overstock SKU (P90D 0 Sales)': 200,
        'No. of RF SKU': 600,
      }),
      makeRow({
        Shop: 'HC63 - 新店',
        'Site Code': 'HC63',
        'Shop Stock Value (CM)': 2000000,
        'Excess Stock Value (P90D 0 Sales)': 1000000, // 50% — skews full company if included
        'No. of SKU Carry': 1000,
        'No. of Overstock SKU (P90D 0 Sales)': 500,
        'No. of RF SKU': 900,
      }),
      totalRow(4000000, 1300000),
    ]);

    for (const [date, buf] of [['2026-09-01', p1], ['2026-10-01', p2]] as const) {
      const res = await request(app)
        .post('/api/admin/stock/batches')
        .set('Cookie', session.cookie)
        .set('x-csrf-token', session.csrf)
        .field('report_date', date)
        .field('report_kind', 'weekly')
        .field('data_category', 'p90d_0sales')
        .attach('file', buf, {
          filename: `By Shop_${date}.xlsx`,
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        });
      expect(res.status).toBe(201);
    }

    const fullRes = await request(app)
      .get('/api/admin/stock/summary?from=2026-09-01&to=2026-10-01')
      .set('Cookie', session.cookie);
    expect(fullRes.status).toBe(200);
    expect(fullRes.body.series.map((p: { store_count: number }) => p.store_count)).toEqual([2, 3]);
    expect(fullRes.body.series[1].ratio).toBeCloseTo(1300000 / 4000000, 6);

    const sameRes = await request(app)
      .get('/api/admin/stock/summary?same_store=1&from=2026-09-01&to=2026-10-01')
      .set('Cookie', session.cookie);
    expect(sameRes.status).toBe(200);
    expect(sameRes.body.series.map((p: { store_count: number }) => p.store_count)).toEqual([2, 2]);
    expect(sameRes.body.series[0].ratio).toBeCloseTo(0.15, 6);
    expect(sameRes.body.series[1].ratio).toBeCloseTo(0.15, 6);
    expect(sameRes.body.series[1].ovs_carry_ratio).toBeCloseTo(0.15, 6);
    expect(sameRes.body.series[1].total_rf_sku).toBe(1100);

    const exportRes = await getBinary('/api/admin/stock/summary/export?months=12&same_store=1');
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers['content-disposition']).toContain('AppleToApple');
  });

  it('lists month-end options and exports By Month / By Shop $0 SKU ratio workbook', async () => {
    // 2027-06 有週更亦有月結；驗證自動採用 2027-06-30（month_end）
    const w1 = await uploadVia('exceljs', '2027-06-18', [ROW_HA02, ROW_HD09], 'weekly');
    expect(w1.status).toBe(201);
    const m1 = await uploadVia('exceljs', '2027-06-30', [ROW_HA02, ROW_HD09], 'month_end');
    expect(m1.status).toBe(201);

    const optRes = await request(app)
      .get('/api/admin/stock/monthly/options')
      .set('Cookie', session.cookie);
    expect(optRes.status).toBe(200);
    expect(optRes.body.ok).toBe(true);
    const jun = (optRes.body.months as Array<{ month: string; report_date: string; is_month_end: boolean }>)
      .find((m) => m.month === '2027-06');
    expect(jun).toMatchObject({ month: '2027-06', report_date: '2027-06-30', is_month_end: true });

    const expRes = await getBinary('/api/admin/stock/monthly/export?months=2027-06&sites=HA02');
    expect(expRes.status).toBe(200);
    expect(expRes.headers['content-disposition']).toContain('Zero_SKU_Ratio_MonthEnd_2027-06');

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(expRes.body as never);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'By OM ($0 SKU佔比)',
      'By Shop ($0 SKU佔比)',
      '匯出說明',
    ]);
    const shopSheet = wb.getWorksheet('By Shop ($0 SKU佔比)')!;
    expect(shopSheet.rowCount).toBe(2); // 表頭 + HA02 一間店
    expect(shopSheet.getRow(2).getCell(1).value).toBe('2027-06');
    expect(shopSheet.getRow(2).getCell(2).value).toBe('2027-06-30');
    expect(shopSheet.getRow(2).getCell(4).value).toBe('HA02');
  });
});

