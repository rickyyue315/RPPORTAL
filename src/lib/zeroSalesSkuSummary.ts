import { normalizeText } from './fields.js';
import {
  hashFileContentAsync,
  openZipSource,
  ZipPartialInvalidError,
  ZipPartialUnsupportedError,
} from './zipPartial.js';
import {
  loadSharedStrings,
  readWorkbookSheetList,
  streamWorksheetRows,
} from './xlsxXmlStream.js';

/**
 * 「90日零銷售」隨批次一併上載的 By SKU 全公司匯總（I14 報表的 By SKU 檢視）。
 *
 * 用途：店舖回覆零銷售 SKU 時，顯示全公司層面的同款貨表現——
 * 「93 間舖有貨、其中 22 間 90 日都冇賣出、全公司合計仍賣出 1,240 件」，
 * 讓店舖知道「唔係隻貨冇人要，係本舖賣唔到」，而不是只見到自己一個 0。
 *
 * 讀取策略：
 *   * 主路徑：透過 `zipPartial` + `xlsxXmlStream` **逐列串流 XML**，偵測到表頭後
 *     只擷取需要的 15–18 欄，不建整份 ExcelJS DOM、不複製整張 9,500×63 矩陣；
 *     同時原生支援「標準 Excel」與「供應商自動匯出（`x:` 前綴 + inlineStr + 無 r 屬性）」。
 *   * 後備路徑：僅當 ZIP64 等不支援的壓縮格式時，才動態載入 ExcelJS 讀取。
 *
 * 資料紀律：
 *   * 數值欄空白、非數字、缺欄一律留 null，絕不寫 0——
 *     0 代表「全公司真的零銷售」，與「冇資料」必須分得開；
 *   * 只認欄名、不認欄序（上游 63 欄，日後中間插欄亦不會錯位）；
 *   * 第 1–3 欄為 Total／總計 的全公司合計列與檔尾「Applied filters」說明列自動剔除。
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
/** 讀取上限：上游 63 欄，留空間給日後加欄；超出視為異常檔（防錯檔／異常寬度） */
const MAX_COLUMNS = 120;
/** 串流解壓後的單一 XML 上限（防 zip bomb；真實 9,500 行檔約 23MB） */
const MAX_STREAMED_XML_BYTES = 64 * 1024 * 1024;
/** sharedStrings.xml 上限 */
const MAX_SHARED_STRINGS_BYTES = 20 * 1024 * 1024;

/** 全公司合計列的標記（大小寫不拘） */
const TOTAL_ROW_LABELS = new Set(['total', 'grand total', '總計', '合計', '總和']);
/** 匯出工具在檔尾加的篩選說明列 */
const FILTER_NOTE_RE = /^applied filters?\s*[:：]/i;

function isNonDataRow(cells: string[]): boolean {
  for (let i = 0; i < 3; i += 1) {
    const t = (cells[i] ?? '').trim();
    if (!t) continue;
    if (TOTAL_ROW_LABELS.has(t.toLowerCase())) return true;
    if (FILTER_NOTE_RE.test(t)) return true;
  }
  return false;
}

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
  if (n === null || n < 0) return null;
  return Math.round(n);
}

function pickColumn(map: Map<string, number>, aliases: readonly string[]): number | undefined {
  for (const a of aliases) {
    const idx = map.get(a);
    if (idx !== undefined) return idx;
  }
  for (const a of aliases) {
    const lower = a.toLowerCase();
    for (const [k, idx] of map.entries()) {
      if (k.toLowerCase() === lower) return idx;
    }
  }
  return undefined;
}

/** 表頭列判定：同一列要同時有 SKU 與 No. of Shop Carry（不綁欄序） */
function isHeaderRow(cells: string[]): boolean {
  let hasSku = false;
  let hasCarry = false;
  for (const c of cells) {
    if (c === 'SKU') hasSku = true;
    else if (c === 'No. of Shop Carry' || c === 'No of Store Carry') hasCarry = true;
  }
  return hasSku && hasCarry;
}

interface RowCollector {
  sheetName: string;
  headers: string[];
  missingOptional: string[];
  wantedCols: Set<number>;
  pushRow(cells: string[]): void;
  finish(): ZeroSalesSkuSummaryParsed;
}

function createRowCollector(
  sheetName: string,
  headers: string[],
  maxRows: number,
  contentHash: string,
): { collector?: RowCollector; immediateFailure?: ZeroSalesSkuSummaryParsed } {
  const colIndex = new Map<string, number>();
  headers.forEach((h, i) => {
    const t = h ?? '';
    if (t && !colIndex.has(t)) colIndex.set(t, i);
  });

  const cols: Record<string, number | undefined> = {};
  const missingRequired: string[] = [];
  for (const [key, aliases] of Object.entries(REQUIRED_HEADERS)) {
    const idx = pickColumn(colIndex, aliases);
    cols[key] = idx;
    if (idx === undefined) missingRequired.push(aliases[0]!);
  }
  if (missingRequired.length) {
    return {
      immediateFailure: {
        ok: false,
        sheetName,
        headers,
        totalRows: 0,
        contentHash,
        errors: [{
          row: 1,
          field: 'header',
          reason: `缺少必要欄位：${missingRequired.join('、')}。請確認是否為 I14 報表的 By SKU 檢視`,
        }],
      },
    };
  }

  const missingOptional: string[] = [];
  for (const [key, aliases] of Object.entries(OPTIONAL_HEADERS)) {
    const idx = pickColumn(colIndex, aliases);
    cols[key] = idx;
    if (idx === undefined) missingOptional.push(aliases[0]!);
  }

  // Only decode columns 0..2 (for Total / Applied filters checks) and mapped fields
  const wantedCols = new Set<number>([0, 1, 2]);
  for (const idx of Object.values(cols)) {
    if (idx !== undefined) wantedCols.add(idx);
  }

  const errors: ZeroSalesSkuSummaryError[] = [];
  const rows: ZeroSalesSkuSummaryRow[] = [];
  const seen = new Set<string>();
  let totalRows = 0;

  const readText = (cells: string[], key: string): string => {
    const idx = cols[key];
    return idx === undefined ? '' : (cells[idx] ?? '');
  };
  const readNum = (cells: string[], key: string): number | null => {
    const idx = cols[key];
    return idx === undefined ? null : parseNum(cells[idx] ?? '');
  };
  const readCount = (cells: string[], key: string): number | null => {
    const idx = cols[key];
    return idx === undefined ? null : parseCount(cells[idx] ?? '');
  };

  return {
    collector: {
      sheetName,
      headers,
      missingOptional,
      wantedCols,
      pushRow(cells: string[]) {
        if (isNonDataRow(cells)) return;
        const sku = readText(cells, 'sku').trim();
        if (!sku) return;
        if (sku === 'SKU') return;

        totalRows += 1;
        if (totalRows > maxRows) {
          if (errors.length < 20) {
            errors.push({
              row: totalRows,
              field: 'file',
              reason: `超出單次最多 ${maxRows} 行限制（此檔為全公司 SKU 清單，約 9,600 行；如持續出現請通知 RP Team）`,
            });
          }
          return;
        }
        if (seen.has(sku)) {
          if (errors.length < 20) {
            errors.push({ row: totalRows, field: 'SKU', reason: `檔案內 SKU「${sku}」重複` });
          }
          return;
        }
        seen.add(sku);

        rows.push({
          sku,
          brand: readText(cells, 'brand'),
          desc_text: readText(cells, 'descText'),
          buyer: readText(cells, 'buyer'),
          supply_source: readText(cells, 'supplySource'),
          item_status: readText(cells, 'itemStatus'),
          carry_shops: readCount(cells, 'carryShops'),
          zero_sale_shops: readCount(cells, 'zeroSaleShops'),
          sold_qty_p90d: readNum(cells, 'soldQty'),
          monthly_sold: readNum(cells, 'monthlySold'),
          shop_stock_qty: readNum(cells, 'shopStockQty'),
          wh_stock_qty: readNum(cells, 'whStockQty'),
          total_stock_qty: readNum(cells, 'totalStockQty'),
          net_sales_p90d: readNum(cells, 'netSales'),
          gp_p90d: readNum(cells, 'gp'),
        });
      },
      finish(): ZeroSalesSkuSummaryParsed {
        if (errors.length) {
          return { ok: false, sheetName, headers, totalRows, errors, missingOptional, contentHash };
        }
        if (!rows.length) {
          return {
            ok: false,
            sheetName,
            headers,
            totalRows: 0,
            missingOptional,
            contentHash,
            errors: [{ row: 1, field: 'file', reason: 'By SKU 檔案沒有任何 SKU 資料列' }],
          };
        }
        return { ok: true, sheetName, headers, totalRows, rows, missingOptional, contentHash };
      },
    },
  };
}

/** ── 主路徑：串流解析 ZIP 內的 worksheet XML ─────────────────────────── */
async function parseViaXmlStream(
  input: Buffer | string,
  maxRows: number,
  contentHash: string,
): Promise<ZeroSalesSkuSummaryParsed> {
  const archive = await openZipSource(input);
  try {
    const sheets = await readWorkbookSheetList(archive);
    if (!sheets.length) {
      return {
        ok: false,
        totalRows: 0,
        contentHash,
        errors: [{
          row: 0,
          field: 'file',
          reason: '無法讀取此檔案（兩種讀取方式都失敗）。請確認是 .xlsx（不是 .xls／.csv／密碼保護或損壞檔案）',
        }],
      };
    }

    let sharedStringsPromise: Promise<string[]> | null = null;
    const getSharedStrings = (): Promise<string[]> => {
      if (!sharedStringsPromise) {
        sharedStringsPromise = loadSharedStrings(archive, MAX_SHARED_STRINGS_BYTES);
      }
      return sharedStringsPromise;
    };

    for (const sheet of sheets) {
      let collector: RowCollector | undefined;
      let immediateFailure: ZeroSalesSkuSummaryParsed | undefined;
      let foundHeader = false;
      let scannedRows = 0;

      await streamWorksheetRows(archive, sheet.path, {
        maxXmlBytes: MAX_STREAMED_XML_BYTES,
        maxColumns: MAX_COLUMNS,
        getSharedStrings,
        getWantedColumns: () => (collector ? collector.wantedCols : null),
        onRow: (row) => {
          if (!foundHeader) {
            scannedRows += 1;
            if (isHeaderRow(row.cells)) {
              foundHeader = true;
              const headers = row.cells.map((c) => c ?? '');
              const setup = createRowCollector(sheet.name, headers, maxRows, contentHash);
              if (setup.immediateFailure) {
                immediateFailure = setup.immediateFailure;
                return false;
              }
              collector = setup.collector;
              return true;
            }
            if (scannedRows >= HEADER_SCAN_ROWS || row.rowNumber >= HEADER_SCAN_ROWS) {
              return false;
            }
            return true;
          }

          if (row.isSelfClosing || !row.cells.some((c) => c)) return true;
          collector!.pushRow(row.cells);
          return true;
        },
      });

      if (immediateFailure) return immediateFailure;
      if (collector) return collector.finish();
    }

    return {
      ok: false,
      totalRows: 0,
      contentHash,
      errors: [{
        row: 1,
        field: 'header',
        reason: '找不到 By SKU 表頭：檔案要包含「SKU」與「No. of Shop Carry」兩欄，請確認是否為 I14 報表的 By SKU 檢視（不是 By Shop）',
      }],
    };
  } finally {
    await archive.close();
  }
}

/** ── 後備路徑：僅用於 ZIP64 等串流讀取器不支援的壓縮格式 ─────────────── */
async function parseViaExcelJsFallback(
  input: Buffer | string,
  maxRows: number,
  contentHash: string,
): Promise<ZeroSalesSkuSummaryParsed> {
  const ExcelJS = (await import('exceljs')).default;
  const workbook = new ExcelJS.Workbook();
  try {
    if (typeof input === 'string') {
      await workbook.xlsx.readFile(input);
    } else {
      await workbook.xlsx.load(input as never);
    }
  } catch {
    return {
      ok: false,
      totalRows: 0,
      contentHash,
      errors: [{
        row: 0,
        field: 'file',
        reason: '無法讀取此檔案（兩種讀取方式都失敗）。請確認是 .xlsx（不是 .xls／.csv／密碼保護或損壞檔案）',
      }],
    };
  }

  for (const ws of workbook.worksheets) {
    const width = Math.min(MAX_COLUMNS, Math.max(ws.columnCount, 1));
    let headerRowNum = 0;
    let headers: string[] = [];
    for (let r = 1; r <= Math.min(HEADER_SCAN_ROWS, ws.rowCount); r += 1) {
      const row = ws.getRow(r);
      const cells: string[] = [];
      for (let c = 1; c <= width; c += 1) cells.push(valueToText(row.getCell(c).value));
      if (isHeaderRow(cells)) {
        headerRowNum = r;
        headers = cells;
        break;
      }
    }
    if (!headerRowNum) continue;

    const setup = createRowCollector(ws.name, headers, maxRows, contentHash);
    if (setup.immediateFailure) return setup.immediateFailure;
    const collector = setup.collector!;

    ws.eachRow((row, rowNumber) => {
      if (rowNumber <= headerRowNum) return;
      const cells: string[] = [];
      let hasAny = false;
      for (const col of collector.wantedCols) {
        const t = valueToText(row.getCell(col + 1).value);
        if (t) hasAny = true;
        cells[col] = t;
      }
      if (hasAny) collector.pushRow(cells);
    });
    return collector.finish();
  }

  return {
    ok: false,
    totalRows: 0,
    contentHash,
    errors: [{
      row: 1,
      field: 'header',
      reason: '找不到 By SKU 表頭：檔案要包含「SKU」與「No. of Shop Carry」兩欄，請確認是否為 I14 報表的 By SKU 檢視（不是 By Shop）',
    }],
  };
}

export async function parseZeroSalesSkuSummaryWorkbook(
  input: Buffer | string,
  maxRows: number,
): Promise<ZeroSalesSkuSummaryParsed> {
  const contentHash = await hashFileContentAsync(input);

  try {
    return await parseViaXmlStream(input, maxRows, contentHash);
  } catch (err) {
    if (err instanceof ZipPartialUnsupportedError) {
      return parseViaExcelJsFallback(input, maxRows, contentHash);
    }
    if (err instanceof ZipPartialInvalidError || (err instanceof Error && (err.message === 'XML_TOO_LARGE' || err.message === 'ZIP_ENTRY_TOO_LARGE'))) {
      return {
        ok: false,
        totalRows: 0,
        contentHash,
        errors: [{
          row: 0,
          field: 'file',
          reason: '無法讀取此檔案（兩種讀取方式都失敗）。請確認是 .xlsx（不是 .xls／.csv／密碼保護或損壞檔案）',
        }],
      };
    }
    return {
      ok: false,
      totalRows: 0,
      contentHash,
      errors: [{
        row: 0,
        field: 'file',
        reason: '無法讀取此檔案（兩種讀取方式都失敗）。請確認是 .xlsx（不是 .xls／.csv／密碼保護或損壞檔案）',
      }],
    };
  }
}
