import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import {
  buildShopStockMonthlyZeroSkuBuffer,
  buildShopStockMtdRankingBuffer,
  buildShopStockRfBuffer,
  buildShopStockStoreBuffer,
  buildShopStockTrendBuffer,
  buildShopStockWeekBuffer,
  filterAndSortWeekRows,
  filterMonthlyPeriodRows,
  filterMtdRankingRows,
  normalizeMonthlyExportFilters,
  normalizeMtdRankingExportFilters,
  normalizeWeekExportFilters,
  shopStockKindLabel,
} from '../src/services/shopStockExport.js';
import { pickMonthEndBatches } from '../src/services/shopStock.js';
import { monthsBeforeDateOnly } from '../src/lib/time.js';
import type {
  ShopStockMonthlyPeriod,
  ShopStockSeriesPoint,
  ShopStockStoreView,
  ShopStockWeek,
  ShopStockWeekRow,
} from '../src/services/shopStock.js';

/**
 * 匯出純函式的單元測試（不碰 DB）：驗證欄位、格式、缺值留空（不是 0），
 * 以及 PPT 工作表與明細表數值一致。
 */

function point(over: Partial<ShopStockSeriesPoint> & { report_date: string }): ShopStockSeriesPoint {
  return {
    report_kind: 'weekly',
    store_count: 3,
    ratio_store_count: 3,
    excluded_store_count: 0,
    total_excess: 100,
    total_excess_over2: 40,
    total_excess_total: 140,
    total_soh: 1000,
    sku_count_0sale: 7,
    total_rf_sku: 4800,
    rf_store_count: 3,
    rf_sku_delta: null,
    ratio: 0.1,
    ratio_over2: 0.04,
    ratio_total: 0.14,
    wow_delta_pt: null,
    ...over,
  } as ShopStockSeriesPoint;
}

describe('monthsBeforeDateOnly', () => {
  it('shifts back by whole months and clamps to the end of the month', () => {
    expect(monthsBeforeDateOnly('2026-10-25', 12)).toBe('2025-10-25');
    expect(monthsBeforeDateOnly('2026-03-31', 1)).toBe('2026-02-28');
    expect(monthsBeforeDateOnly('2026-01-15', 13)).toBe('2024-12-15');
  });

  it('returns an empty string for malformed input', () => {
    expect(monthsBeforeDateOnly('2026-1-5', 1)).toBe('');
    expect(monthsBeforeDateOnly('', 1)).toBe('');
  });
});

describe('buildShopStockTrendBuffer', () => {
  it('keeps a null ratio blank (never 0) and mirrors it on the PPT sheet', async () => {
    const rows = [
      point({ report_date: '2026-09-27', ratio: null, total_soh: 0, wow_delta_pt: null }),
      point({ report_date: '2026-10-04', ratio: 0.085, wow_delta_pt: 8.5 }),
      point({ report_date: '2026-10-25', ratio: 0.0876, wow_delta_pt: 0.26 }),
    ];
    const buffer = await buildShopStockTrendBuffer({
      rows,
      kpi: {
        report_date: '2026-10-25',
        report_kind: 'weekly',
        store_count: 3,
        total_excess: 100,
        total_excess_over2: 40,
        total_excess_total: 140,
        total_soh: 1000,
        sku_count_0sale: 7,
        total_rf_sku: 4800,
        rf_store_count: 3,
        rf_sku_delta: 12,
        ratio: 0.0876,
        ratio_over2: 0.04,
        ratio_total: 0.14,
        prev_report_date: '2026-10-04',
        wow_delta_pt: 0.26,
        wow_delta_pt_over2: 0,
        wow_delta_pt_total: 0,
      },
      companyAvgRatio: 0.0876,
      months: 12,
      generatedAt: '2026-10-25 20:30:00',
    });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as never);
    expect(workbook.worksheets.map((w) => w.name)).toEqual(['佔比趨勢', 'PPT 圖表用', '匯出說明']);

    const detail = workbook.getWorksheet('佔比趨勢')!;
    expect(detail.getRow(1).getCell(1).value).toBe('期別');
    expect(detail.getRow(1).getCell(14).value).toBe('0 Sale SKU 數');
    // 同一份資料亦帶出 RF SKU 數字
    expect(detail.getRow(1).getCell(15).value).toBe('RF SKU 合計');
    expect(detail.getRow(1).getCell(16).value).toBe('RF 資料店數');
    expect(detail.getRow(1).getCell(17).value).toBe('RF SKU 較上期');
    expect(detail.getRow(2).getCell(15).value).toBe(4800);
    expect(detail.getRow(2).getCell(16).value).toBe(3);
    expect(detail.getRow(2).getCell(17).value).toBeNull();
    expect(detail.getRow(2).getCell(1).value).toBe('2026-09-27');
    expect(detail.getRow(2).getCell(2).value).toBe('27Sep2026');
    expect(detail.getRow(2).getCell(3).value).toBe('週更');
    // 分母 0 → 比率 null，儲存格留空（若寫 0 會畫出一條假 0% 線）
    expect(detail.getRow(2).getCell(8).value).toBeNull();
    expect(detail.getRow(3).getCell(8).value).toBeCloseTo(0.085, 10);
    expect(detail.getRow(3).getCell(9).value).toBeCloseTo(8.5, 10);
    expect(detail.getColumn(8).numFmt).toBe('0.0%');
    expect(detail.getColumn(1).numFmt).toBe('@');

    const ppt = workbook.getWorksheet('PPT 圖表用')!;
    expect(ppt.actualRowCount).toBe(4);
    expect(ppt.getCell(2, 1).value).toBe('2026-09-27');
    expect(ppt.getCell(2, 2).value).toBeNull();
    expect(ppt.getCell(4, 2).value).toBeCloseTo(0.0876, 10);
    expect(ppt.getColumn(2).numFmt).toBe('0.0%');

    const info = workbook.getWorksheet('匯出說明')!;
    const labels: string[] = [];
    info.eachRow((row, n) => { if (n > 1) labels.push(String(row.getCell(1).value ?? '')); });
    expect(labels).toContain('口徑');
    expect(labels).toContain('產生時間（HK）');
    expect(labels).toContain('RF SKU 合計（全公司）');
  });

  it('still produces a valid workbook when there is no data at all', async () => {
    const buffer = await buildShopStockTrendBuffer({
      rows: [],
      kpi: null,
      companyAvgRatio: null,
      months: 3,
      generatedAt: '2026-10-25 20:30:00',
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as never);
    expect(workbook.getWorksheet('佔比趨勢')!.actualRowCount).toBe(1);
    expect(workbook.getWorksheet('PPT 圖表用')!.actualRowCount).toBe(1);
  });
});

describe('shopStockKindLabel', () => {
  it('maps the three authoritative report kinds and falls back safely', () => {
    expect(shopStockKindLabel('weekly')).toBe('週更');
    expect(shopStockKindLabel('month_end')).toBe('月結');
    expect(shopStockKindLabel('ad_hoc')).toBe('臨時');
    expect(shopStockKindLabel(null)).toBe('—');
  });
});

// ---------------------------------------------------------------------------
// 每店明細匯出（跟住畫面篩選）
// ---------------------------------------------------------------------------

function weekRow(over: Partial<ShopStockWeekRow> & { site_code: string }): ShopStockWeekRow {
  return {
    shop: '',
    om: '',
    shop_nature: '',
    shop_type: '',
    source_row: null,
    sku_count_0sale: null,
    excess_qty_0sale: null,
    excess_value_0sale: null,
    sku_count_over2: null,
    excess_qty_over2: null,
    excess_value_over2: null,
    excess_value_total: null,
    shop_stock_qty_cm: null,
    shop_stock_value_cm: null,
    sold_qty_p90d: null,
    net_sales_p90d: null,
    rf_sku_count: null,
    sku_carry_count: null,
    ovs_carry_ratio: null,
    ratio: null,
    ratio_over2: null,
    ratio_total: null,
    rank: null,
    prev_ratio: null,
    prev_rf_sku_count: null,
    rf_sku_delta: null,
    delta_pt: null,
    is_new: false,
    is_new_store: false,
    new_reason: null,
    first_seen: null,
    deadstock_value: null,
    shop_stock_value: null,
    wow_delta_pt: null,
    ...over,
  } as ShopStockWeekRow;
}

function mockWeek(rows: ShopStockWeekRow[]): ShopStockWeek {
  return {
    report_date: '2026-10-25',
    report_kind: 'weekly',
    prev_report_date: '2026-10-18',
    store_count: rows.length,
    company_ratio: 0.0839,
    new_store_grace_days: 90,
    totals: {
      store_count: rows.length,
      ratio: 0.0839,
      total_excess: 27840384.31,
      total_soh: 331846573.47,
      total_rf_sku: 478945,
      rf_store_count: rows.length,
      rf_sku_delta: -1655,
      total_sku_carry: 5000,
      ovs_carry_ratio: 0.1151,
    },
    rows,
  };
}

describe('normalizeWeekExportFilters', () => {
  it('falls back to the defaults for unknown values instead of failing the export', () => {
    expect(normalizeWeekExportFilters({})).toEqual({ q: '', sort: 'ratio_desc', only: '' });
    expect(normalizeWeekExportFilters({ sort: 'drop_table', only: 'nonsense' })).toEqual({
      q: '',
      sort: 'ratio_desc',
      only: '',
    });
    expect(normalizeWeekExportFilters({ q: '  HA02  ', sort: 'rf_desc', only: 'worse' })).toEqual({
      q: 'HA02',
      sort: 'rf_desc',
      only: 'worse',
    });
  });
});

describe('filterAndSortWeekRows（匯出 = 畫面所見）', () => {
  const rows = [
    weekRow({ site_code: 'HA02', shop: '沙田連城廣場', om: '李嘉欣', ratio: 0.1979, deadstock_value: 364000, shop_stock_value: 1839000, wow_delta_pt: -0.35, rf_sku_count: 4880, rank: 1 }),
    weekRow({ site_code: 'HD09', shop: '觀塘apm', om: '黃志明', ratio: 0.1755, deadstock_value: 298000, shop_stock_value: 1698000, wow_delta_pt: 0.81, rf_sku_count: 3990, rank: 2 }),
    weekRow({ site_code: 'HC63', shop: '旺角彌敦道', om: '陳大文', ratio: null, deadstock_value: null, shop_stock_value: 0, wow_delta_pt: null, rf_sku_count: 5210, rank: null }),
    weekRow({ site_code: 'HE15', shop: '將軍澳PopCorn', om: '鄭大文', ratio: 0.1432, deadstock_value: 178000, shop_stock_value: 1243000, wow_delta_pt: 1.06, rf_sku_count: 2540, rank: 3 }),
  ];

  it('searches across site code, shop, OM and shop nature (case-insensitive)', () => {
    const out = filterAndSortWeekRows(rows, normalizeWeekExportFilters({ q: 'hd09' }));
    expect(out.map((r) => r.site_code)).toEqual(['HD09']);
    const byOm = filterAndSortWeekRows(rows, normalizeWeekExportFilters({ q: '陳大文' }));
    expect(byOm.map((r) => r.site_code)).toEqual(['HC63']);
  });

  it('keeps only the shops that got worse (or better) on the WoW filter', () => {
    // 預設排序係佔比高 → 低，所以 HD09(0.1755) 在 HE15(0.1432) 前面
    const worse = filterAndSortWeekRows(rows, normalizeWeekExportFilters({ only: 'worse' }));
    expect(worse.map((r) => r.site_code)).toEqual(['HD09', 'HE15']);
    const better = filterAndSortWeekRows(rows, normalizeWeekExportFilters({ only: 'better' }));
    expect(better.map((r) => r.site_code)).toEqual(['HA02']);
  });

  it('sorts by the chosen column and always puts missing values last', () => {
    const asc = filterAndSortWeekRows(rows, normalizeWeekExportFilters({ sort: 'ratio_asc' }));
    expect(asc.map((r) => r.site_code)).toEqual(['HE15', 'HD09', 'HA02', 'HC63']);
    const rf = filterAndSortWeekRows(rows, normalizeWeekExportFilters({ sort: 'rf_desc' }));
    expect(rf[0]!.site_code).toBe('HC63');
    const excess = filterAndSortWeekRows(rows, normalizeWeekExportFilters({ sort: 'excess_desc' }));
    expect(excess[0]!.site_code).toBe('HA02');
  });
});

describe('buildShopStockWeekBuffer', () => {
  it('writes one row per shop with the on-screen columns and keeps nulls blank', async () => {
    const rows = [
      weekRow({ site_code: 'HA02', shop: '沙田連城廣場', om: '李嘉欣', shop_nature: '商場', ratio: 0.1979, deadstock_value: 364000, shop_stock_value: 1839000, wow_delta_pt: -0.35, rf_sku_count: 4880, rf_sku_delta: 12, ovs_carry_ratio: 0.198, rank: 1 }),
      weekRow({ site_code: 'HD09', shop: '觀塘apm', om: '黃志明', shop_nature: '商場', ratio: 0.1755, deadstock_value: 298000, shop_stock_value: 1698000, wow_delta_pt: 0.81, rf_sku_count: null, rf_sku_delta: null, ovs_carry_ratio: null, rank: 2 }),
      weekRow({ site_code: 'HC71', shop: '屯門市廣場', om: '張家明', shop_nature: '超級市場', ratio: 0.1, deadstock_value: 100, shop_stock_value: 1000, wow_delta_pt: 0.2, rf_sku_count: 100, rf_sku_delta: 0, ovs_carry_ratio: 0.1, rank: null, is_new: true, new_reason: 'new_store' }),
    ];
    const week = mockWeek(rows);
    const filters = normalizeWeekExportFilters({ sort: 'ratio_desc' });
    const buffer = await buildShopStockWeekBuffer({
      week,
      filters,
      rows: filterAndSortWeekRows(rows, filters),
      generatedAt: '2026-10-25 20:30:00',
    });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as never);
    expect(workbook.worksheets.map((w) => w.name)).toEqual(['每店明細', '匯出說明']);

    const sheet = workbook.getWorksheet('每店明細')!;
    const headers: string[] = [];
    sheet.getRow(1).eachCell((cell, col) => { headers[col - 1] = String(cell.value ?? ''); });
    expect(headers[0]).toBe('排名');
    expect(headers[1]).toBe('Site');
    expect(headers[7]).toBe('不良存貨 SKU ÷ 店內貨品');
    expect(headers[10]).toBe('不良存貨佔比');
    expect(headers[11]).toBe('不良存貨佔比 WoW（pp）');
    expect(headers[12]).toBe('狀態');

    // 排序：佔比高 → 低
    expect(sheet.getCell(2, 2).value).toBe('HA02');
    expect(sheet.getCell(3, 2).value).toBe('HD09');
    expect(sheet.getCell(4, 2).value).toBe('HC71');
    // 比率存小數、格式用百分比；金額用千分位
    expect(sheet.getCell(2, 11).value).toBeCloseTo(0.1979, 10);
    expect(sheet.getColumn(11).numFmt).toBe('0.0%');
    expect(sheet.getColumn(9).numFmt).toBe('#,##0');
    expect(sheet.getColumn(12).numFmt).toBe('+0.00;-0.00;0.00');
    // 缺值留空（唔係 0）
    expect(sheet.getCell(3, 6).value).toBeNull();
    expect(sheet.getCell(3, 8).value).toBeNull();
    // 真 0 要照寫 0（RF 較上期）
    expect(sheet.getCell(4, 7).value).toBe(0);
    // 新店照列但唔佔名次，並標明原因
    expect(sheet.getCell(4, 1).value).toBeNull();
    expect(sheet.getCell(4, 13).value).toBe('新店');

    const info = workbook.getWorksheet('匯出說明')!;
    const labels: string[] = [];
    info.eachRow((row, n) => { if (n > 1) labels.push(String(row.getCell(1).value ?? '')); });
    expect(labels).toContain('口徑');
    expect(labels).toContain('搜尋');
    expect(labels).toContain('排序');
    expect(labels).toContain('產生時間（HK）');
  });
});

// ---------------------------------------------------------------------------
// MTD 排行榜匯出（全部符合篩選店舖，兩個口徑並列）
// ---------------------------------------------------------------------------

describe('MTD 排行榜匯出', () => {
  const rows = [
    weekRow({
      site_code: 'HA02', shop: '沙田連城廣場', om: '李嘉欣', shop_nature: 'Local',
      ovs_carry_ratio: 0.2, ovs_carry_delta_pt: 0.3, sku_count_0sale: 200, sku_carry_count: 1000,
      ratio: 0.18, wow_delta_pt: -0.2, deadstock_value: 180000, shop_stock_value: 1000000,
    }),
    weekRow({
      site_code: 'HD09', shop: '觀塘apm', om: '黃志明', shop_nature: 'Mix',
      ovs_carry_ratio: 0.15, ovs_carry_delta_pt: -0.1, sku_count_0sale: 150, sku_carry_count: 1000,
      ratio: 0.2, wow_delta_pt: 0.4, deadstock_value: 200000, shop_stock_value: 1000000,
    }),
    weekRow({
      site_code: 'HE15', shop: '將軍澳PopCorn', om: '李嘉欣', shop_nature: 'Non Tourist',
      ovs_carry_ratio: 0.25, ovs_carry_delta_pt: 0.5, sku_count_0sale: 250, sku_carry_count: 1000,
      ratio: 0.12, wow_delta_pt: 0.1, deadstock_value: 120000, shop_stock_value: 1000000,
    }),
    weekRow({
      site_code: 'HC71', shop: '屯門市廣場', om: '李嘉欣', shop_nature: 'Tourist',
      ovs_carry_ratio: 0.1, ovs_carry_delta_pt: null, sku_count_0sale: 100, sku_carry_count: 1000,
      ratio: 0.05, wow_delta_pt: null, deadstock_value: 50000, shop_stock_value: 1000000,
      is_new: true, new_reason: 'new_store',
    }),
  ];

  it('normalizes the metric/nature and falls back to safe defaults', () => {
    expect(normalizeMtdRankingExportFilters({})).toEqual({ metric: 'sku', om: '', nature: '' });
    expect(normalizeMtdRankingExportFilters({ metric: 'value', om: '  HIPPO ', nature: 'local' })).toEqual({
      metric: 'value',
      om: 'HIPPO',
      nature: 'local',
    });
    expect(normalizeMtdRankingExportFilters({ metric: 'drop_table', nature: 'nonsense' })).toEqual({
      metric: 'sku',
      om: '',
      nature: '',
    });
  });

  it('filters by OM and by the normalized Shop Nature group', () => {
    const omOnly = filterMtdRankingRows(rows, { metric: 'sku', om: '李嘉欣', nature: '' });
    expect(omOnly.map((row) => row.site_code).sort()).toEqual(['HA02', 'HC71', 'HE15']);

    const localOnly = filterMtdRankingRows(rows, { metric: 'sku', om: '', nature: 'local' });
    expect(localOnly.map((row) => row.site_code).sort()).toEqual(['HA02', 'HE15']);

    const tourist = filterMtdRankingRows(rows, { metric: 'sku', om: '', nature: 'tourist' });
    expect(tourist.map((row) => row.site_code)).toEqual(['HC71']);
  });

  it('exports every filtered shop with both metrics, ranks, and new shops at the bottom', async () => {
    const week = mockWeek(rows);
    const filters = { metric: 'value' as const, om: '', nature: '' as const };
    const buffer = await buildShopStockMtdRankingBuffer({
      week,
      filters,
      rows: filterMtdRankingRows(rows, filters),
      generatedAt: '2026-10-25 20:30:00',
    });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as never);
    expect(workbook.worksheets.map((w) => w.name)).toEqual(['MTD 排行榜', '匯出說明']);

    const sheet = workbook.getWorksheet('MTD 排行榜')!;
    const headers: string[] = [];
    sheet.getRow(1).eachCell((cell, col) => { headers[col - 1] = String(cell.value ?? ''); });
    expect(headers[0]).toBe('名次（現行口徑）');
    expect(headers[5]).toBe('不良 SKU 佔比');
    expect(headers[6]).toBe('不良 SKU 名次');
    expect(headers[9]).toBe('不良存貨值佔比');
    expect(headers[10]).toBe('不良存貨值名次');
    expect(headers[14]).toBe('狀態');

    // 現行口徑 = 存貨值：HD09 20% > HA02 18% > HE15 12%；新店 HC71 排最後
    expect(sheet.getCell(2, 2).value).toBe('HD09');
    expect(sheet.getCell(3, 2).value).toBe('HA02');
    expect(sheet.getCell(4, 2).value).toBe('HE15');
    expect(sheet.getCell(5, 2).value).toBe('HC71');
    expect(sheet.getCell(2, 1).value).toBe(1);
    expect(sheet.getCell(3, 1).value).toBe(2);
    expect(sheet.getCell(4, 1).value).toBe(3);
    expect(sheet.getCell(5, 1).value).toBeNull();
    // SKU 名次：HE15 #1、HA02 #2、HD09 #3；新店冇名次
    expect(sheet.getCell(2, 7).value).toBe(3);
    expect(sheet.getCell(3, 7).value).toBe(2);
    expect(sheet.getCell(4, 7).value).toBe(1);
    expect(sheet.getCell(5, 7).value).toBeNull();
    // 存貨值名次
    expect(sheet.getCell(2, 11).value).toBe(1);
    expect(sheet.getCell(3, 11).value).toBe(2);
    expect(sheet.getCell(4, 11).value).toBe(3);
    // 與上期用現行口徑，新店留空
    expect(sheet.getCell(2, 14).value).toBeCloseTo(0.4, 10);
    expect(sheet.getCell(5, 14).value).toBeNull();
    expect(sheet.getCell(5, 15).value).toBe('新店（不參與排名）');
    expect(sheet.getColumn(6).numFmt).toBe('0.00%');
    expect(sheet.getColumn(14).numFmt).toBe('+0.00;-0.00;0.00');

    const info = workbook.getWorksheet('匯出說明')!;
    const content = new Map<string, string>();
    info.eachRow((row, n) => {
      if (n > 1) content.set(String(row.getCell(1).value ?? ''), String(row.getCell(2).value ?? ''));
    });
    expect(content.get('排序口徑')).toContain('不良存貨值佔比');
    expect(content.get('匯出店數')).toBe('4');
    expect(content.get('參與排名店數')).toBe('3');
    expect(content.get('未參與排名')).toContain('1 間');
  });

  it('sorts by SKU ratio when that is the current metric', async () => {
    const week = mockWeek(rows);
    const filters = { metric: 'sku' as const, om: '', nature: '' as const };
    const buffer = await buildShopStockMtdRankingBuffer({
      week,
      filters,
      rows: filterMtdRankingRows(rows, filters),
      generatedAt: '2026-10-25 20:30:00',
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as never);
    const sheet = workbook.getWorksheet('MTD 排行榜')!;
    expect(sheet.getCell(2, 2).value).toBe('HE15');
    expect(sheet.getCell(3, 2).value).toBe('HA02');
    expect(sheet.getCell(4, 2).value).toBe('HD09');
    expect(sheet.getCell(5, 2).value).toBe('HC71');
    expect(sheet.getCell(2, 1).value).toBe(1);
    expect(sheet.getCell(2, 14).value).toBeCloseTo(0.5, 10);
  });
});

describe('buildShopStockRfBuffer', () => {
  it('writes the trend plus both shop rankings and keeps the new-store exclusion', async () => {
    const week = mockWeek([
      weekRow({ site_code: 'HA02', shop: '沙田連城廣場', om: '李嘉欣', rf_sku_count: 4880, rf_sku_delta: 12, ovs_carry_ratio: 0.198, sku_count_0sale: 500, sku_carry_count: 2525, rank: 1 }),
      weekRow({ site_code: 'HD09', shop: '觀塘apm', om: '黃志明', rf_sku_count: 3990, rf_sku_delta: -30, ovs_carry_ratio: 0.1755, sku_count_0sale: 400, sku_carry_count: 2280, rank: 2 }),
      weekRow({ site_code: 'HC71', shop: '屯門市廣場', om: '張家明', rf_sku_count: 100, rf_sku_delta: 0, ovs_carry_ratio: 0.9, sku_count_0sale: 90, sku_carry_count: 100, rank: null, is_new: true, new_reason: 'new_store' }),
    ]);
    const buffer = await buildShopStockRfBuffer({
      series: [
        point({ report_date: '2026-10-18', total_rf_sku: 480600, rf_sku_delta: null, ovs_carry_ratio: 0.1147 }),
        point({ report_date: '2026-10-25', total_rf_sku: 478945, rf_sku_delta: -1655, ovs_carry_ratio: 0.1151 }),
      ],
      kpi: null,
      week,
      months: 12,
      generatedAt: '2026-10-25 20:30:00',
    });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as never);
    expect(workbook.worksheets.map((w) => w.name)).toEqual([
      'RF SKU 走勢',
      'RF SKU 店舖排名',
      '不良÷店內貨品 排名',
      '匯出說明',
    ]);

    const trend = workbook.getWorksheet('RF SKU 走勢')!;
    expect(trend.getCell(1, 4).value).toBe('RF SKU 合計');
    expect(trend.getCell(1, 7).value).toBe('不良存貨 SKU ÷ 店內貨品');
    expect(trend.getCell(2, 4).value).toBe(480600);
    expect(trend.getCell(3, 4).value).toBe(478945);
    // 較上期（pp）由相鄰兩期自己計：0.1151 - 0.1147 = 0.04pp
    expect(trend.getCell(3, 8).value).toBeCloseTo(0.04, 6);
    expect(trend.getColumn(7).numFmt).toBe('0.0%');

    // RF 排名：有有效 RF 數字嘅店（新店都參與，RF 係絕對數）
    const rfRank = workbook.getWorksheet('RF SKU 店舖排名')!;
    expect(rfRank.getCell(1, 6).value).toBe('RF SKU');
    expect(rfRank.getCell(2, 2).value).toBe('HA02');
    expect(rfRank.getCell(3, 2).value).toBe('HD09');
    expect(rfRank.getCell(4, 2).value).toBe('HC71');

    // 不良÷店內貨品排名：新店唔參與（同一套排除規則）
    const ovsRank = workbook.getWorksheet('不良÷店內貨品 排名')!;
    expect(ovsRank.getCell(1, 8).value).toBe('不良存貨 SKU ÷ 店內貨品');
    expect(ovsRank.actualRowCount).toBe(3); // 表頭 + 兩間店
    expect(ovsRank.getCell(2, 2).value).toBe('HA02');
    expect(ovsRank.getCell(3, 2).value).toBe('HD09');
  });
});

describe('buildShopStockStoreBuffer', () => {
  it('writes only the store own rows plus the company weighted line', async () => {
    const view: ShopStockStoreView = {
      has_data: true,
      site_code: 'HA02',
      series: [
        { report_date: '2026-10-18', report_kind: 'weekly', ratio: 0.099, wow_delta_pt: null, excess_value_0sale: 360000, shop_stock_value_cm: 3636000, ovs_carry_ratio: 0.19 },
        { report_date: '2026-10-25', report_kind: 'weekly', ratio: 0.0839, wow_delta_pt: -1.51, excess_value_0sale: 364000, shop_stock_value_cm: 4339000, ovs_carry_ratio: 0.198 },
      ],
      company_series: [
        { report_date: '2026-10-18', ratio: 0.0847, wow_delta_pt: null, ovs_carry_ratio: 0.1147 },
        { report_date: '2026-10-25', ratio: 0.0839, wow_delta_pt: -0.08, ovs_carry_ratio: 0.1151 },
      ],
      kpi: {
        report_date: '2026-10-25',
        report_kind: 'weekly',
        ratio: 0.0839,
        wow_delta_pt: -1.51,
        total_soh: 4339000,
        total_excess: 364000,
        sku_count_0sale: 500,
        shop_stock_value_cm: 4339000,
        excess_value_0sale: 364000,
        company_ratio: 0.0839,
        delta_vs_company_pt: 0,
        ovs_carry_ratio: 0.198,
        company_ovs_carry_ratio: 0.1151,
      },
      company_avg_ratio: 0.0839,
    };
    const buffer = await buildShopStockStoreBuffer({ view, generatedAt: '2026-10-25 20:30:00' });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as never);
    expect(workbook.worksheets.map((w) => w.name)).toEqual(['本店走勢', '匯出說明']);

    const sheet = workbook.getWorksheet('本店走勢')!;
    expect(sheet.getCell(1, 3).value).toBe('不良存貨佔比');
    expect(sheet.getCell(1, 6).value).toBe('全公司加權佔比');
    expect(sheet.actualRowCount).toBe(3); // 表頭 + 兩期
    expect(sheet.getCell(2, 1).value).toBe('2026-10-18');
    expect(sheet.getCell(2, 3).value).toBeCloseTo(0.099, 10);
    expect(sheet.getCell(3, 1).value).toBe('2026-10-25');
    // 與全公司差距（pp）：0.0839 - 0.0839 = 0
    expect(sheet.getCell(3, 7).value).toBeCloseTo(0, 6);
    expect(sheet.getColumn(3).numFmt).toBe('0.0%');

    // 匯出說明要寫明店舖代號，同埋只含本店
    const info = workbook.getWorksheet('匯出說明')!;
    const labels: string[] = [];
    info.eachRow((row, n) => { if (n > 1) labels.push(String(row.getCell(1).value ?? '')); });
    expect(labels).toContain('店舖');
    expect(labels).toContain('口徑');
    // 「店舖」一列的內容 = 自己的 site code（唔會出現其他店）
    const siteValue = info.getCell(labels.indexOf('店舖') + 2, 2).value;
    expect(siteValue).toBe('HA02');
  });

  it('never writes the store stock value or the excess value into the workbook', async () => {
    const view: ShopStockStoreView = {
      has_data: true,
      site_code: 'HA02',
      series: [
        { report_date: '2026-10-18', report_kind: 'weekly', ratio: 0.099, wow_delta_pt: null, excess_value_0sale: 360000, shop_stock_value_cm: 3636000, ovs_carry_ratio: 0.19 },
        { report_date: '2026-10-25', report_kind: 'weekly', ratio: 0.0839, wow_delta_pt: -1.51, excess_value_0sale: 364000, shop_stock_value_cm: 4339000, ovs_carry_ratio: 0.198 },
      ],
      company_series: [
        { report_date: '2026-10-18', ratio: 0.0847, wow_delta_pt: null, ovs_carry_ratio: 0.1147 },
        { report_date: '2026-10-25', ratio: 0.0839, wow_delta_pt: -0.08, ovs_carry_ratio: 0.1151 },
      ],
      kpi: {
        report_date: '2026-10-25',
        report_kind: 'weekly',
        ratio: 0.0839,
        wow_delta_pt: -1.51,
        total_soh: 4339000,
        total_excess: 364000,
        sku_count_0sale: 500,
        shop_stock_value_cm: 4339000,
        excess_value_0sale: 364000,
        company_ratio: 0.0839,
        delta_vs_company_pt: 0,
        ovs_carry_ratio: 0.198,
        company_ovs_carry_ratio: 0.1151,
      },
      company_avg_ratio: 0.0839,
    };
    const buffer = await buildShopStockStoreBuffer({ view, generatedAt: '2026-10-25 20:30:00' });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as never);

    // 表頭唔可以有金額欄
    const sheet = workbook.getWorksheet('本店走勢')!;
    const headers: string[] = [];
    sheet.getRow(1).eachCell((cell) => { headers.push(String(cell.value ?? '')); });
    expect(headers).not.toContain('店舖存貨值（CM）');
    expect(headers).not.toContain('不良存貨值（P90D 0 Sales）');
    expect(headers).toEqual([
      '期別', '週次', '不良存貨佔比', '較上期（pp）',
      '不良存貨 SKU ÷ 店內貨品', '全公司加權佔比', '與全公司差距（pp）',
      'D item 佔比', '全公司 D item 佔比', 'D item Shop Turnday (90D COGS)',
    ]);

    // 全份 workbook（含說明頁）任何一個數值格都唔可以係金額
    const forbidden = new Set([360000, 3636000, 364000, 4339000, 500]);
    const hits: number[] = [];
    for (const ws of workbook.worksheets) {
      ws.eachRow((row) => {
        row.eachCell((cell) => {
          if (typeof cell.value === 'number' && forbidden.has(cell.value)) hits.push(cell.value);
        });
      });
    }
    expect(hits).toEqual([]);

    // 說明頁要講明刻意唔包含金額
    const info = workbook.getWorksheet('匯出說明')!;
    const labels: string[] = [];
    info.eachRow((row, n) => { if (n > 1) labels.push(String(row.getCell(1).value ?? '')); });
    expect(labels).toContain('不包含的資料');
  });
});

// ===========================================================================
// 月結（Month End）$0 SKU 佔比匯出（By Month / By OM / By Shop）
// ===========================================================================

describe('pickMonthEndBatches', () => {
  it('prefers month_end within each month and falls back to latest date otherwise', () => {
    const picked = pickMonthEndBatches([
      { report_date: '2026-10-04', report_kind: 'weekly' },
      { report_date: '2026-10-25', report_kind: 'weekly' },
      { report_date: '2026-10-31', report_kind: 'month_end' },
      { report_date: '2026-09-20', report_kind: 'weekly' },
      { report_date: '2026-09-27', report_kind: 'weekly' },
      { report_date: '2026-11-08', report_kind: 'weekly' },
      { report_date: '2026-11-30', report_kind: 'month_end' },
    ]);
    expect(picked.map((p) => ({
      month: p.month,
      report_date: p.report_date,
      is_month_end: p.is_month_end,
    }))).toEqual([
      { month: '2026-09', report_date: '2026-09-27', is_month_end: false },
      { month: '2026-10', report_date: '2026-10-31', is_month_end: true },
      { month: '2026-11', report_date: '2026-11-30', is_month_end: true },
    ]);
  });
});

describe('normalizeMonthlyExportFilters & filterMonthlyPeriodRows', () => {
  it('normalizes months, month_end_only, om, and sites safely', () => {
    expect(
      normalizeMonthlyExportFilters({
        months: '2026-10, 2026-09, bad, 2026-10',
        month_end_only: '1',
        om: ' CANDY ',
        sites: 'ha01, hb02 , HA01',
      }),
    ).toEqual({
      months: ['2026-09', '2026-10'],
      monthEndOnly: true,
      om: 'CANDY',
      sites: ['HA01', 'HB02'],
    });
  });

  it('filters rows by OM and sites', () => {
    const rows = [
      { site_code: 'HA01', om: 'CANDY' },
      { site_code: 'HB02', om: 'CANDY' },
      { site_code: 'HC03', om: 'EVA' },
    ] as ShopStockWeekRow[];

    expect(
      filterMonthlyPeriodRows(rows, { months: [], monthEndOnly: false, om: 'CANDY', sites: [] }).map((r) => r.site_code),
    ).toEqual(['HA01', 'HB02']);

    expect(
      filterMonthlyPeriodRows(rows, { months: [], monthEndOnly: false, om: '', sites: ['HB02', 'HC03'] }).map((r) => r.site_code),
    ).toEqual(['HB02', 'HC03']);
  });
});

function makeWeekRow(over: Partial<ShopStockWeekRow> & { site_code: string }): ShopStockWeekRow {
  return {
    shop: `${over.site_code} - 店舖`,
    om: 'CANDY',
    shop_nature: 'Tourist',
    shop_type: 'EXISTING',
    source_row: 1,
    sku_count_0sale: 100,
    excess_qty_0sale: 100,
    excess_value_0sale: 10000,
    sku_count_over2: 0,
    excess_qty_over2: 0,
    excess_value_over2: 0,
    excess_value_total: 10000,
    shop_stock_qty_cm: 1000,
    shop_stock_value_cm: 100000,
    sold_qty_p90d: 0,
    net_sales_p90d: 0,
    rf_sku_count: 800,
    sku_carry_count: 1000,
    ovs_carry_ratio: 0.1,
    d_item_qty: null,
    d_item_value: null,
    d_item_turnday: null,
    d_item_ratio: null,
    shop_turnday: null,
    p90d_daily_cogs: null,
    ratio: 0.1,
    ratio_over2: 0,
    ratio_total: 0.1,
    rank: 1,
    prev_ratio: null,
    prev_ovs_carry_ratio: null,
    prev_d_item_ratio: null,
    prev_rf_sku_count: null,
    rf_sku_delta: null,
    delta_pt: null,
    ovs_carry_delta_pt: null,
    d_item_delta_pt: null,
    is_new: false,
    is_new_store: false,
    new_reason: null,
    first_seen: '2026-01-01',
    deadstock_value: 10000,
    shop_stock_value: 100000,
    wow_delta_pt: null,
    ...over,
  };
}

function makeMonthlyPeriod(month: string, reportDate: string, rows: ShopStockWeekRow[]): ShopStockMonthlyPeriod {
  const week: ShopStockWeek = {
    report_date: reportDate,
    report_kind: 'month_end',
    prev_report_date: null,
    store_count: rows.length,
    new_store_grace_days: 90,
    has_d_item: false,
    totals: {
      total_excess: 0,
      total_soh: 0,
      ratio: null,
      total_rf_sku: null,
      rf_store_count: 0,
      sku_count_0sale: 0,
      sku_carry_count: null,
      ovs_carry_ratio: null,
      total_d_item_qty: null,
      total_d_item_value: null,
      d_item_ratio: null,
      d_item_turnday: null,
    },
    rows,
  };
  return {
    month,
    report_date: reportDate,
    report_kind: 'month_end',
    is_month_end: true,
    week,
  };
}

describe('buildShopStockMonthlyZeroSkuBuffer', () => {
  it('builds By OM (weighted + total) and By Shop sheets for a single month', async () => {
    const period = makeMonthlyPeriod('2026-10', '2026-10-31', [
      makeWeekRow({
        site_code: 'HC01',
        shop: 'HC01 - 元朗廣場2',
        om: 'EVA',
        shop_nature: 'Local',
        deadstock_value: 30000,
        shop_stock_value: 200000,
        ratio: 0.15,
        sku_count_0sale: 200,
        sku_carry_count: 1000,
        ovs_carry_ratio: 0.2,
      }),
      makeWeekRow({
        site_code: 'HA01',
        shop: 'HA01 - 上水',
        om: 'CANDY',
        shop_nature: 'Tourist',
        deadstock_value: 10000,
        shop_stock_value: 100000,
        ratio: 0.1,
        sku_count_0sale: 50,
        sku_carry_count: 500,
        ovs_carry_ratio: 0.1,
      }),
      makeWeekRow({
        site_code: 'HA02',
        shop: 'HA02 - 奧海城',
        om: 'CANDY',
        shop_nature: 'Non Tourist',
        deadstock_value: 20000,
        shop_stock_value: 300000,
        ratio: 20000 / 300000,
        sku_count_0sale: 150,
        sku_carry_count: 1500,
        ovs_carry_ratio: 0.1,
      }),
    ]);

    const buffer = await buildShopStockMonthlyZeroSkuBuffer({
      periods: [period],
      filters: { months: ['2026-10'], monthEndOnly: false, om: '', sites: [] },
      generatedAt: '2026-10-31 20:00:00',
    });

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer as never);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'By OM (0銷售佔比)',
      'By Shop (0銷售佔比)',
      '匯出說明',
    ]);

    const omSheet = wb.getWorksheet('By OM (0銷售佔比)')!;
    expect(omSheet.getRow(1).values).toEqual([
      undefined,
      '月份',
      '報表日期',
      'OM',
      '店數',
      '0銷售貨值佔比',
      '0銷售SKU數佔比',
      '0銷售存貨值',
      '店舖存貨值 (CM)',
      '0銷售SKU數',
      'SKU Carry',
    ]);
    // CANDY 排先過 EVA（A→Z）
    expect(omSheet.getRow(2).getCell(3).value).toBe('CANDY');
    expect(omSheet.getRow(2).getCell(4).value).toBe(2);
    // CANDY 加權 VALUE佔比 = (10000 + 20000) / (100000 + 300000) = 0.075
    expect(omSheet.getRow(2).getCell(5).value).toBeCloseTo(0.075, 10);
    // CANDY 加權 NO佔比 = (50 + 150) / (500 + 1500) = 0.1
    expect(omSheet.getRow(2).getCell(6).value).toBeCloseTo(0.1, 10);

    expect(omSheet.getRow(3).getCell(3).value).toBe('EVA');
    expect(omSheet.getRow(3).getCell(5).value).toBeCloseTo(0.15, 10);
    expect(omSheet.getRow(3).getCell(6).value).toBeCloseTo(0.2, 10);

    // 合計列 = (30000 + 30000) / (400000 + 200000) = 0.1；SKU = (200 + 200) / (2000 + 1000)
    expect(omSheet.getRow(4).getCell(3).value).toBe('合計');
    expect(omSheet.getRow(4).getCell(4).value).toBe(3);
    expect(omSheet.getRow(4).getCell(5).value).toBeCloseTo(0.1, 10);
    expect(omSheet.getRow(4).getCell(6).value).toBeCloseTo(400 / 3000, 10);

    const shopSheet = wb.getWorksheet('By Shop (0銷售佔比)')!;
    expect(shopSheet.getRow(1).getCell(7).value).toBe('0銷售貨值佔比');
    expect(shopSheet.getRow(1).getCell(8).value).toBe('0銷售SKU數佔比');
    expect(shopSheet.getRow(1).getCell(9).value).toBe('0銷售存貨值');
    expect(shopSheet.getRow(1).getCell(11).value).toBe('0銷售SKU數');
    expect(shopSheet.getRow(2).getCell(3).value).toBe('CANDY');
    expect(shopSheet.getRow(2).getCell(4).value).toBe('HA01');
    expect(shopSheet.getRow(2).getCell(5).value).toBe('上水');
    expect(shopSheet.getRow(2).getCell(6).value).toBe('遊客區');
    expect(shopSheet.getRow(2).getCell(7).value).toBeCloseTo(0.1, 10);
    expect(shopSheet.getRow(2).getCell(8).value).toBeCloseTo(0.1, 10);
  });

  it('adds By Shop 跨月對比 sheet when multiple months are exported', async () => {
    const p1 = makeMonthlyPeriod('2026-09', '2026-09-30', [
      makeWeekRow({ site_code: 'HA01', shop: 'HA01 - 上水', om: 'CANDY', ratio: 0.08, ovs_carry_ratio: 0.12 }),
    ]);
    const p2 = makeMonthlyPeriod('2026-10', '2026-10-31', [
      makeWeekRow({ site_code: 'HA01', shop: 'HA01 - 上水', om: 'CANDY', ratio: 0.09, ovs_carry_ratio: 0.11 }),
    ]);

    const buffer = await buildShopStockMonthlyZeroSkuBuffer({
      periods: [p2, p1], // 故意倒序，確認自動按月升序
      filters: { months: ['2026-09', '2026-10'], monthEndOnly: false, om: '', sites: ['HA01'] },
      generatedAt: '2026-10-31 20:00:00',
    });

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer as never);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'By OM (0銷售佔比)',
      'By Shop (0銷售佔比)',
      'By Shop 0銷售跨月對比',
      '匯出說明',
    ]);

    const pivot = wb.getWorksheet('By Shop 0銷售跨月對比')!;
    expect(pivot.getRow(1).values).toEqual([
      undefined,
      'OM',
      'Site',
      'Shop',
      'Shop Nature',
      '2026-09 0銷售貨值佔比',
      '2026-09 0銷售SKU數佔比',
      '2026-10 0銷售貨值佔比',
      '2026-10 0銷售SKU數佔比',
    ]);
    expect(pivot.getRow(2).getCell(5).value).toBeCloseTo(0.08, 10);
    expect(pivot.getRow(2).getCell(6).value).toBeCloseTo(0.12, 10);
    expect(pivot.getRow(2).getCell(7).value).toBeCloseTo(0.09, 10);
    expect(pivot.getRow(2).getCell(8).value).toBeCloseTo(0.11, 10);
  });
});
