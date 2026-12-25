import { normalizeText } from './fields.js';
import { normalizeSiteCode } from '../services/stores.js';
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
 * 「By Shop」I14 庫存報表解析器。
 *
 * 讀取策略：
 *   * 主路徑：透過 `zipPartial` + `xlsxXmlStream` **逐列串流 XML**，同時原生支援
 *     標準 Excel 與供應商非標準格式（`x:` 前綴、無 `r` 座標、自閉合 `<x:row />`），
 *     不需 JSZip 重打包與 ExcelJS DOM。
 *   * 後備路徑：僅當 ZIP64 等不支援格式時，動態載入 ExcelJS 讀取。
 *
 * 資料清洗順序（不可調換）：
 *   ① 剔除 Column A = `Total` 的整列（匯出工具自帶全公司合計，Site Code 會撞真店 HA02）
 *   ② 跳過全空白列
 *   ③ 跳過頁腳列（`Applied filters: …`；判定 = 沒有 Site Code／只有 A 欄有內容）
 *   ④ 最後才做 Site Code 重複檢查
 */

/** 報表完整 36 欄（依原檔次序）。僅作參考與 payload 文件化，實際以表頭文字映射。 */
export const SHOP_STOCK_COLUMNS = [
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
] as const;

/** 文字欄（表頭原文 → 欄位） */
const TEXT_FIELDS = {
  shop: 'Shop',
  siteCode: 'Site Code',
  om: 'OM',
  shopNature: 'Shop Nature',
  shopType: 'Shop Type',
} as const;

/** 數值欄（表頭原文 → 欄位）；空值一律 NULL，不寫 0 */
const NUMBER_FIELDS = {
  skuCount0sale: 'No. of Overstock SKU (P90D 0 Sales)',
  skuCountOver2: 'No. of Overstock SKU (>2*Monthly Sold Qty & >2pcs)',
  excessQty0sale: 'Excess Stock Qty (P90D 0 Sales)',
  excessQtyOver2: 'Excess Stock Qty (>2*Monthly Sold Qty & >2pcs)',
  excessValue0sale: 'Excess Stock Value (P90D 0 Sales)',
  excessValueOver2: 'Excess Stock Value (>2*Monthly Sold Qty & >2pcs)',
  excessValueTotal: 'Excess Stock Value',
  shopStockQtyCm: 'Shop Stock Qty (CM)',
  shopStockValueCm: 'Shop Stock Value (CM)',
  soldQtyP90d: 'Sold Qty (P90D)',
  netSalesP90d: 'Net Sales (P90D)',
} as const;

/** 缺任何一欄都算表格不正確 —— 逐欄列出，方便 admin 對照上游格式是否改版 */
const REQUIRED_HEADERS: readonly string[] = [
  ...Object.values(TEXT_FIELDS),
  ...Object.values(NUMBER_FIELDS),
];

/** 全公司合計列的 Column A 標記 */
const TOTAL_ROW_LABEL = 'total';

/** 解壓後總量上限（防 zip bomb；正常檔案 < 1MB） */
const MAX_UNZIPPED_BYTES = 20 * 1024 * 1024;

/** 表頭列最多往下找幾列 */
const HEADER_SCAN_ROWS = 10;

const MAX_COLUMNS = 120;
const MAX_WARNINGS = 20;

export interface ShopStockParsedRow {
  siteCode: string;
  shop: string;
  om: string;
  shopNature: string;
  shopType: string;
  /** 原檔行號（1-based，Excel 列號） */
  sourceRow: number;
  skuCount0sale: number | null;
  skuCountOver2: number | null;
  excessQty0sale: number | null;
  excessQtyOver2: number | null;
  excessValue0sale: number | null;
  excessValueOver2: number | null;
  excessValueTotal: number | null;
  shopStockQtyCm: number | null;
  shopStockValueCm: number | null;
  soldQtyP90d: number | null;
  netSalesP90d: number | null;
  /** 36 欄原文（表頭文字 → 文字值），供日後加欄位／追溯 */
  payload: Record<string, string>;
}

export interface ShopStockParseError {
  row: number;
  field: string;
  reason: string;
  siteCode?: string;
}

export interface ShopStockParseSkipped {
  total: number;
  blank: number;
  footer: number;
}

export interface ShopStockParsed {
  ok: boolean;
  sheetName?: string;
  /** 表頭原文（依原檔次序） */
  headers?: string[];
  rows?: ShopStockParsedRow[];
  /** 已接受的資料列數 */
  totalRows: number;
  /** 表頭以下掃描過的列數（含被剔除的列） */
  sourceRows: number;
  skipped: ShopStockParseSkipped;
  warnings: string[];
  errors?: ShopStockParseError[];
  contentHash: string;
}

function valueToText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
    return normalizeText(v as never);
  }
  if (typeof v === 'object') {
    const c = v as { result?: unknown; text?: unknown; richText?: Array<{ text?: unknown }> };
    if ('result' in c) return valueToText(c.result);
    if (Array.isArray(c.richText)) return c.richText.map((p) => valueToText(p.text)).join('');
    if ('text' in c) return valueToText(c.text);
  }
  return '';
}

/**
 * 表頭文字正規化：NFKC（全形 → 半形）＋ 壓縮空白 ＋ 小寫 ＋ `×` → `*`。
 */
function headerKey(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/×/g, '*')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** 千分位逗號 → 數字；空字串 / 非數字 → null（絕不寫 0） */
function parseNumberText(text: string): number | null {
  const t = text.replace(/,/g, '').replace(/\s+/g, '');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function buildHeaderColumns(cells: string[]): { columns: Map<string, number>; headers: string[] } {
  const columns = new Map<string, number>();
  const headers: string[] = [];
  for (let i = 0; i < cells.length; i += 1) {
    const text = cells[i] ?? '';
    headers.push(text);
    if (!text) continue;
    const key = headerKey(text);
    if (!columns.has(key)) columns.set(key, i + 1);
  }
  return { columns, headers };
}

function isCandidateHeader(columns: Map<string, number>): boolean {
  const needed = [
    headerKey(TEXT_FIELDS.siteCode),
    headerKey(NUMBER_FIELDS.shopStockValueCm),
    headerKey(NUMBER_FIELDS.excessValue0sale),
  ];
  return needed.every((k) => columns.has(k));
}

interface SheetRowCollector {
  pushRow(rowNumber: number, texts: string[], cellsDefined: number): boolean;
  finish(): ShopStockParsed;
}

function createSheetCollector(
  sheetName: string,
  headerRow: number,
  columns: Map<string, number>,
  headers: string[],
  maxRows: number,
  contentHash: string,
): { collector?: SheetRowCollector; immediateFailure?: ShopStockParsed } {
  const skipped: ShopStockParseSkipped = { total: 0, blank: 0, footer: 0 };
  const warnings: string[] = [];
  const errors: ShopStockParseError[] = [];

  const missing = REQUIRED_HEADERS.filter((h) => !columns.has(headerKey(h)));
  if (missing.length) {
    return {
      immediateFailure: {
        ok: false,
        sheetName,
        headers,
        totalRows: 0,
        sourceRows: 0,
        skipped,
        warnings,
        errors: [{
          row: headerRow,
          field: 'header',
          reason: `缺少必要欄位：${missing.join(' ／ ')}`,
        }],
        contentHash,
      },
    };
  }

  const shopColumn = columns.get(headerKey(TEXT_FIELDS.shop))!;
  const siteColumn = columns.get(headerKey(TEXT_FIELDS.siteCode))!;
  const headerColCount = headers.length;
  const fieldColumns = new Map<string, number>();
  for (const [field, label] of Object.entries(TEXT_FIELDS)) fieldColumns.set(field, columns.get(headerKey(label))!);
  for (const [field, label] of Object.entries(NUMBER_FIELDS)) fieldColumns.set(field, columns.get(headerKey(label))!);

  const rows: ShopStockParsedRow[] = [];
  const seen = new Map<string, number[]>();
  const footerRows: number[] = [];
  let lastDataRow = 0;
  let sourceRows = 0;

  return {
    collector: {
      pushRow(r: number, rawTexts: string[], cellsDefined: number): boolean {
        sourceRows += 1;
        let nonEmpty = 0;
        for (let i = 0; i < headerColCount; i += 1) {
          if ((rawTexts[i] ?? '') !== '') nonEmpty += 1;
        }
        if (nonEmpty === 0) {
          skipped.blank += 1;
          return true;
        }

        const columnA = headerKey(rawTexts[0] ?? '');
        const shopCell = headerKey(rawTexts[shopColumn - 1] ?? '');
        if (columnA === TOTAL_ROW_LABEL || shopCell === TOTAL_ROW_LABEL) {
          skipped.total += 1;
          return true;
        }

        const siteCodeRaw = rawTexts[siteColumn - 1] ?? '';
        const siteCode = normalizeSiteCode(siteCodeRaw);

        if (!siteCode) {
          let onlyColumnA = true;
          for (let i = 1; i < headerColCount; i += 1) {
            if ((rawTexts[i] ?? '') !== '') {
              onlyColumnA = false;
              break;
            }
          }
          if (onlyColumnA || cellsDefined < headerColCount) {
            skipped.footer += 1;
            footerRows.push(r);
            return true;
          }
          errors.push({ row: r, field: TEXT_FIELDS.siteCode, reason: 'Site Code 為必填' });
          return true;
        }

        if (rows.length >= maxRows) {
          errors.push({ row: r, field: 'file', reason: `超出單次最多 ${maxRows} 行限制` });
          return false;
        }

        const numeric: Record<string, number | null> = {};
        for (const [field, label] of Object.entries(NUMBER_FIELDS)) {
          const raw = rawTexts[(fieldColumns.get(field) ?? 1) - 1] ?? '';
          const parsed = parseNumberText(raw);
          numeric[field] = parsed;
          if (raw !== '' && parsed === null && warnings.length < MAX_WARNINGS) {
            warnings.push(`第 ${r} 列「${label}」不是數字（${raw}），已視為空白`);
          }
        }

        const payload: Record<string, string> = {};
        headers.forEach((header, i) => {
          const key = header || `Column ${i + 1}`;
          if (!(key in payload)) payload[key] = rawTexts[i] ?? '';
        });
        const rowSkippedNumeric = Object.values(numeric).every((v) => v === null);
        if (rowSkippedNumeric && warnings.length < MAX_WARNINGS) {
          warnings.push(`第 ${r} 列（${siteCode}）所有統計數值為空白`);
        }

        rows.push({
          siteCode,
          shop: normalizeText(rawTexts[shopColumn - 1] ?? ''),
          om: normalizeText(rawTexts[fieldColumns.get('om')! - 1] ?? ''),
          shopNature: normalizeText(rawTexts[fieldColumns.get('shopNature')! - 1] ?? ''),
          shopType: normalizeText(rawTexts[fieldColumns.get('shopType')! - 1] ?? ''),
          sourceRow: r,
          skuCount0sale: numeric.skuCount0sale ?? null,
          skuCountOver2: numeric.skuCountOver2 ?? null,
          excessQty0sale: numeric.excessQty0sale ?? null,
          excessQtyOver2: numeric.excessQtyOver2 ?? null,
          excessValue0sale: numeric.excessValue0sale ?? null,
          excessValueOver2: numeric.excessValueOver2 ?? null,
          excessValueTotal: numeric.excessValueTotal ?? null,
          shopStockQtyCm: numeric.shopStockQtyCm ?? null,
          shopStockValueCm: numeric.shopStockValueCm ?? null,
          soldQtyP90d: numeric.soldQtyP90d ?? null,
          netSalesP90d: numeric.netSalesP90d ?? null,
          payload,
        });
        lastDataRow = r;
        const prev = seen.get(siteCode);
        if (prev) prev.push(r);
        else seen.set(siteCode, [r]);
        return true;
      },
      finish(): ShopStockParsed {
        if (footerRows.length && footerRows.some((r) => r < lastDataRow)) {
          const firstBad = footerRows.find((r) => r < lastDataRow)!;
          errors.push({
            row: firstBad,
            field: 'row',
            reason: '頁腳列出現在資料列之間，檔案格式不正確（可能被插入空白／說明列）',
          });
        }

        for (const [siteCode, rowNumbers] of seen) {
          if (rowNumbers.length > 1) {
            errors.push({
              row: rowNumbers[1]!,
              field: TEXT_FIELDS.siteCode,
              reason: `Site Code「${siteCode}」在檔案內重複（行 ${rowNumbers.join('、')}）`,
              siteCode,
            });
          }
        }

        if (!rows.length && !errors.length) {
          errors.push({ row: headerRow, field: 'row', reason: '檔案沒有資料列' });
        }

        const result: ShopStockParsed = {
          ok: errors.length === 0,
          sheetName,
          headers,
          totalRows: rows.length,
          sourceRows,
          skipped,
          warnings,
          contentHash,
        };
        if (errors.length) result.errors = errors;
        else result.rows = rows;
        return result;
      },
    },
  };
}

async function parseViaXmlStream(
  input: Buffer | string,
  maxRows: number,
  contentHash: string,
  empty: ShopStockParsed,
): Promise<ShopStockParsed> {
  const archive = await openZipSource(input);
  try {
    const sheets = await readWorkbookSheetList(archive);
    if (!sheets.length) {
      return {
        ...empty,
        errors: [{ row: 0, field: 'file', reason: '無法讀取此檔案，請上載 .xlsx' }],
      };
    }

    let sharedStringsPromise: Promise<string[]> | null = null;
    const getSharedStrings = (): Promise<string[]> => {
      if (!sharedStringsPromise) {
        sharedStringsPromise = loadSharedStrings(archive, MAX_UNZIPPED_BYTES);
      }
      return sharedStringsPromise;
    };

    for (const sheet of sheets) {
      let collector: SheetRowCollector | undefined;
      let immediateFailure: ShopStockParsed | undefined;
      let foundHeader = false;

      await streamWorksheetRows(archive, sheet.path, {
        maxXmlBytes: MAX_UNZIPPED_BYTES,
        maxColumns: MAX_COLUMNS,
        getSharedStrings,
        onRow: (row) => {
          if (!foundHeader) {
            if (row.rowNumber > HEADER_SCAN_ROWS) return false;
            const { columns, headers } = buildHeaderColumns(row.cells);
            if (isCandidateHeader(columns)) {
              foundHeader = true;
              const setup = createSheetCollector(
                sheet.name,
                row.rowNumber,
                columns,
                headers,
                maxRows,
                contentHash,
              );
              if (setup.immediateFailure) {
                immediateFailure = setup.immediateFailure;
                return false;
              }
              collector = setup.collector;
              return true;
            }
            if (row.rowNumber >= HEADER_SCAN_ROWS) return false;
            return true;
          }
          return collector!.pushRow(row.rowNumber, row.cells, row.cellsDefined);
        },
      });

      if (immediateFailure) return immediateFailure;
      if (collector) return collector.finish();
    }

    return {
      ...empty,
      errors: [{
        row: 0,
        field: 'header',
        reason: '找不到表頭列：需包含 Site Code、Excess Stock Value (P90D 0 Sales)、Shop Stock Value (CM)',
      }],
    };
  } finally {
    await archive.close();
  }
}

async function parseViaExcelJsFallback(
  input: Buffer | string,
  maxRows: number,
  contentHash: string,
  empty: ShopStockParsed,
): Promise<ShopStockParsed> {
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
      ...empty,
      errors: [{ row: 0, field: 'file', reason: '無法讀取此檔案，請上載 .xlsx' }],
    };
  }

  for (const sheet of workbook.worksheets) {
    const maxRow = Math.min(HEADER_SCAN_ROWS, sheet.rowCount || 0);
    for (let r = 1; r <= maxRow; r += 1) {
      const row = sheet.getRow(r);
      const colCount = Math.max(row.cellCount, sheet.columnCount || 0);
      const headerTexts: string[] = [];
      for (let c = 1; c <= colCount; c += 1) headerTexts.push(valueToText(row.getCell(c).value));
      const { columns, headers } = buildHeaderColumns(headerTexts);
      if (!isCandidateHeader(columns)) continue;

      const setup = createSheetCollector(sheet.name, r, columns, headers, maxRows, contentHash);
      if (setup.immediateFailure) return setup.immediateFailure;
      const collector = setup.collector!;
      const rowCount = sheet.rowCount || 0;
      for (let dr = r + 1; dr <= rowCount; dr += 1) {
        const dRow = sheet.getRow(dr);
        const texts: string[] = [];
        for (let c = 1; c <= headers.length; c += 1) texts.push(valueToText(dRow.getCell(c).value));
        if (!collector.pushRow(dr, texts, dRow.cellCount)) break;
      }
      return collector.finish();
    }
  }

  return {
    ...empty,
    errors: [{
      row: 0,
      field: 'header',
      reason: '找不到表頭列：需包含 Site Code、Excess Stock Value (P90D 0 Sales)、Shop Stock Value (CM)',
    }],
  };
}

export async function parseShopStockWorkbook(
  input: Buffer | string,
  maxRows: number,
): Promise<ShopStockParsed> {
  const contentHash = await hashFileContentAsync(input);
  const empty: ShopStockParsed = {
    ok: false,
    totalRows: 0,
    sourceRows: 0,
    skipped: { total: 0, blank: 0, footer: 0 },
    warnings: [],
    contentHash,
  };

  try {
    return await parseViaXmlStream(input, maxRows, contentHash, empty);
  } catch (err) {
    if (err instanceof ZipPartialUnsupportedError) {
      return parseViaExcelJsFallback(input, maxRows, contentHash, empty);
    }
    if (err instanceof ZipPartialInvalidError || err instanceof Error) {
      return {
        ...empty,
        errors: [{ row: 0, field: 'file', reason: '無法讀取此檔案，請上載 .xlsx' }],
      };
    }
    return {
      ...empty,
      errors: [{ row: 0, field: 'file', reason: '無法讀取此檔案，請上載 .xlsx' }],
    };
  }
}
