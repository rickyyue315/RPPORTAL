import ExcelJS from 'exceljs';
import { normalizeText } from './fields.js';
import { hashFileContent } from './excelImport.js';

/**
 * 「90日零銷售」隨批次一併上載的 By SKU 全公司匯總（I14 報表的 By SKU 檢視）。
 *
 * 用途：店舖回覆零銷售 SKU 時，顯示全公司層面的同款貨表現——
 * 「93 間舖有貨、其中 22 間 90 日都冇賣出、全公司合計仍賣出 1,240 件」，
 * 讓店舖知道「唔係隻貨冇人要，係本舖賣唔到」，而不是只見到自己一個 0。
 *
 * 資料紀律：
 *   * 數值欄空白、非數字、缺欄一律留 null，絕不寫 0——
 *     0 代表「全公司真的零銷售」，與「冇資料」必須分得開；
 *   * 只認欄名、不認欄序（上游 61 欄，日後中間插欄亦不會錯位）；
 *   * 第 1 欄為 Total／總計 的全公司合計列自動剔除，
 *     否則同一 SKU 會被合計列重複計入。
 */

/** 硬性必要欄位：缺任何一欄即代表格式不正確，整檔拒絕 */
const REQUIRED_HEADERS = {
  sku: ['SKU'],
  carryShops: ['No. of Shop Carry', 'No of Store Carry'],
  zeroSaleShops: ['No. of Overstock Shop (P90D 0 Sales)'],
  soldQty: ['Sold Qty (P90D)'],
} as const;

/** 選填欄位：缺欄只提示、不拒絕（上游偶爾改名，不應因此擋住整個零銷售派發） */
const OPTIONAL_HEADERS = {
  brand: ['Brand'],
  descText: ['SKU Desc'],
  buyer: ['Buyer'],
  supplySource: ['Supply Source'],
  itemStatus: ['Item Status'],
  monthlySold: ['Shop Monthly Sold Qty (P90D)'],
  shopStockQty: ['Shop Stock Qty (CM)', 'Shop Stock Qty (LM)'],
  whStockQty: ['WH Stock Qty (CM)'],
  totalStockQty: ['Total Stock Qty (CM)'],
  netSales: ['Net Sales (P90D)'],
  gp: ['GP$ (P90D)'],
} as const;

const HEADER_SCAN_ROWS = 6;
const HEADER_SCAN_COLUMNS = 80;

/** 全公司合計列的第 1 欄標記（大小寫不拘） */
const TOTAL_ROW_LABELS = new Set(['total', 'grand total', '總計', '合計', '總和']);

export interface ZeroSalesSkuSummaryRow {
  sku: string;
  brand: string;
  desc_text: string;
  buyer: string;
  supply_source: string;
  item_status: string;
  /** No. of Shop Carry：有貨店舖數 */
  carry_shops: number | null;
  /** No. of Overstock Shop (P90D 0 Sales)：90 日零銷售且有過量存貨的店舖數 */
  zero_sale_shops: number | null;
  /** Sold Qty (P90D)：全公司 90 日合計賣出件數 */
  sold_qty_p90d: number | null;
  monthly_sold: number | null;
  shop_stock_qty: number | null;
  wh_stock_qty: number | null;
  total_stock_qty: number | null;
  net_sales_p90d: number | null;
  gp_p90d: number | null;
}

export interface ZeroSalesSkuSummaryError {
  row: number;
  field: string;
  reason: string;
}

export interface ZeroSalesSkuSummaryParsed {
  ok: boolean;
  sheetName?: string;
  headers?: string[];
  totalRows: number;
  rows?: ZeroSalesSkuSummaryRow[];
  errors?: ZeroSalesSkuSummaryError[];
  /** 缺欄但可繼續的欄位（已按 null 處理），只作提示 */
  missingOptional?: string[];
  contentHash?: string;
}

function valueToText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return normalizeText(v as never);
  if (typeof v === 'object') {
    const c = v as { result?: unknown; text?: unknown; richText?: Array<{ text?: unknown }> };
    if ('result' in c && c.result !== undefined) return valueToText(c.result);
    if (Array.isArray(c.richText)) return c.richText.map((p) => valueToText(p.text)).join('').trim();
    if ('text' in c) return valueToText(c.text);
  }
  return '';
}

function cellText(cell: ExcelJS.Cell): string {
  return valueToText(cell.value);
}

/** 數值：容許千分位；空白／非數字 → null（不當 0） */
function parseNum(text: string): number | null {
  const t = text.replace(/,/g, '').trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** 店舖數：必須是非負整數；小數、負數、空白 → null */
function parseCount(text: string): number | null {
  const n = parseNum(text);
  if (n === null) return null;
  if (n < 0) return null;
  return Math.round(n);
}

function pickColumn(map: Map<string, number>, aliases: readonly string[]): number | undefined {
  for (const a of aliases) {
    const idx = map.get(a);
    if (idx !== undefined) return idx;
  }
  // 輕微改寫（例如多了空格）時退回包含比對
  for (const a of aliases) {
    for (const [k, idx] of map.entries()) {
      if (k.toLowerCase() === a.toLowerCase()) return idx;
    }
  }
  return undefined;
}

export async function parseZeroSalesSkuSummaryWorkbook(
  buffer: Buffer,
  maxRows: number,
): Promise<ZeroSalesSkuSummaryParsed> {
  const contentHash = hashFileContent(buffer);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as never);
  } catch {
    return {
      ok: false, totalRows: 0, contentHash,
      errors: [{ row: 0, field: 'file', reason: '無法讀取此檔案，請上載 .xlsx' }],
    };
  }

  // 找表頭列：必須同時有 SKU 與 No. of Shop Carry（不綁欄序）
  let sheet: ExcelJS.Worksheet | undefined;
  let headerRowNum = 0;
  let headerWidth = 0;
  outer: for (const ws of workbook.worksheets) {
    const width = Math.min(HEADER_SCAN_COLUMNS, Math.max(ws.columnCount, 1));
    for (let r = 1; r <= Math.min(HEADER_SCAN_ROWS, ws.rowCount); r++) {
      const row = ws.getRow(r);
      let hasSku = false;
      let hasCarry = false;
      for (let c = 1; c <= width; c++) {
        const t = cellText(row.getCell(c));
        if (t === 'SKU') hasSku = true;
        else if (t === 'No. of Shop Carry' || t === 'No of Store Carry') hasCarry = true;
      }
      if (hasSku && hasCarry) {
        sheet = ws;
        headerRowNum = r;
        headerWidth = width;
        break outer;
      }
    }
  }
  if (!sheet) {
    return {
      ok: false, totalRows: 0, contentHash,
      errors: [{
        row: 0, field: 'header',
        reason: '找不到 By SKU 表頭：需包含「SKU」與「No. of Shop Carry」欄，請確認是否為 I14 報表的 By SKU 檢視',
      }],
    };
  }

  const headers: string[] = [];
  for (let c = 1; c <= headerWidth; c++) headers.push(cellText(sheet.getRow(headerRowNum).getCell(c)));
  const colIndex = new Map<string, number>();
  headers.forEach((h, i) => { if (h && !colIndex.has(h)) colIndex.set(h, i + 1); });

  const cols: Record<string, number | undefined> = {};
  const missingRequired: string[] = [];
  for (const [key, aliases] of Object.entries(REQUIRED_HEADERS)) {
    const idx = pickColumn(colIndex, aliases);
    cols[key] = idx;
    if (idx === undefined) missingRequired.push(aliases[0]!);
  }
  if (missingRequired.length) {
    return {
      ok: false, sheetName: sheet.name, headers, totalRows: 0, contentHash,
      errors: [{
        row: headerRowNum, field: 'header',
        reason: `缺少必要欄位：${missingRequired.join('、')}。請確認是否為 I14 報表的 By SKU 檢視`,
      }],
    };
  }
  const missingOptional: string[] = [];
  for (const [key, aliases] of Object.entries(OPTIONAL_HEADERS)) {
    const idx = pickColumn(colIndex, aliases);
    cols[key] = idx;
    if (idx === undefined) missingOptional.push(aliases[0]!);
  }

  const errors: ZeroSalesSkuSummaryError[] = [];
  const rows: ZeroSalesSkuSummaryRow[] = [];
  const seen = new Set<string>();
  let totalRows = 0;

  const readText = (row: ExcelJS.Row, key: string): string => {
    const idx = cols[key];
    return idx === undefined ? '' : cellText(row.getCell(idx));
  };
  const readNum = (row: ExcelJS.Row, key: string): number | null => {
    const idx = cols[key];
    return idx === undefined ? null : parseNum(cellText(row.getCell(idx)));
  };
  const readCount = (row: ExcelJS.Row, key: string): number | null => {
    const idx = cols[key];
    return idx === undefined ? null : parseCount(cellText(row.getCell(idx)));
  };

  sheet.eachRow((row, rowNumber) => {
    if (rowNumber <= headerRowNum) return;
    const firstCell = cellText(row.getCell(1)).trim();
    // 全公司合計列：不剔除會令同一 SKU 重複出現
    if (TOTAL_ROW_LABELS.has(firstCell.toLowerCase())) return;
    const sku = readText(row, 'sku').trim();
    if (!sku) return;
    // 重複表頭列（有些匯出檔每頁重印表頭）
    if (sku === 'SKU') return;

    totalRows++;
    if (totalRows > maxRows) {
      if (errors.length < 20) errors.push({ row: rowNumber, field: 'file', reason: `超出單次最多 ${maxRows} 行限制` });
      return;
    }
    if (seen.has(sku)) {
      errors.push({ row: rowNumber, field: 'SKU', reason: `檔案內 SKU「${sku}」重複` });
      return;
    }
    seen.add(sku);

    rows.push({
      sku,
      brand: readText(row, 'brand'),
      desc_text: readText(row, 'descText'),
      buyer: readText(row, 'buyer'),
      supply_source: readText(row, 'supplySource'),
      item_status: readText(row, 'itemStatus'),
      carry_shops: readCount(row, 'carryShops'),
      zero_sale_shops: readCount(row, 'zeroSaleShops'),
      sold_qty_p90d: readNum(row, 'soldQty'),
      monthly_sold: readNum(row, 'monthlySold'),
      shop_stock_qty: readNum(row, 'shopStockQty'),
      wh_stock_qty: readNum(row, 'whStockQty'),
      total_stock_qty: readNum(row, 'totalStockQty'),
      net_sales_p90d: readNum(row, 'netSales'),
      gp_p90d: readNum(row, 'gp'),
    });
  });

  if (errors.length) {
    return { ok: false, sheetName: sheet.name, headers, totalRows, errors, missingOptional, contentHash };
  }
  if (!rows.length) {
    return {
      ok: false, sheetName: sheet.name, headers, totalRows: 0, missingOptional, contentHash,
      errors: [{ row: headerRowNum, field: 'file', reason: 'By SKU 檔案沒有任何 SKU 資料列' }],
    };
  }
  return { ok: true, sheetName: sheet.name, headers, totalRows, rows, missingOptional, contentHash };
}
