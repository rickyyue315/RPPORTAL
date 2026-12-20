import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { normalizeText } from './fields.js';
import { hashFileContent } from './excelImport.js';

/**
 * 「90日零銷售」隨批次一併上載的 By SKU 全公司匯總（I14 報表的 By SKU 檢視）。
 *
 * 用途：店舖回覆零銷售 SKU 時，顯示全公司層面的同款貨表現——
 * 「93 間舖有貨、其中 22 間 90 日都冇賣出、全公司合計仍賣出 1,240 件」，
 * 讓店舖知道「唔係隻貨冇人要，係本舖賣唔到」，而不是只見到自己一個 0。
 *
 * 兩種來源格式（同一份報表、兩種存檔方式）：
 *   1. 標準 Excel 另存（sharedStrings／預設 namespace）→ 用 ExcelJS 讀；
 *   2. **供應商自動匯出**（單一 Export 工作表、`<x:row>`／`<x:c>` 前綴 namespace、
 *      inline string、無 sharedStrings、儲存格無 `r` 屬性）→ ExcelJS 直接開唔到，
 *      改用 `readGridFromExportXml()` 寬鬆讀取器。
 *      2026-12-08 真實檔 `By SKU_ALLSKU_08Dec2026.xlsx`（2.8MB／23MB XML／63 欄／9,4xx 行）
 *      就係呢種；檔尾另有一列「Applied filters: …」篩選說明，SKU 欄空白會被略過。
 *
 * 資料紀律：
 *   * 數值欄空白、非數字、缺欄一律留 null，絕不寫 0——
 *     0 代表「全公司真的零銷售」，與「冇資料」必須分得開；
 *   * 只認欄名、不認欄序（上游 63 欄，日後中間插欄亦不會錯位）；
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
/** 讀取上限：上游 63 欄，留空間給日後加欄；超出視為異常檔（防錯檔／異常寬度） */
const MAX_COLUMNS = 120;

/** 全公司合計列的第 1 欄標記（大小寫不拘） */
const TOTAL_ROW_LABELS = new Set(['total', 'grand total', '總計', '合計', '總和']);
/** 匯出工具在檔尾加的篩選說明列（例：`Applied filters:\r\ndummy filter (I14 SKU Summary) is not 0…`） */
const FILTER_NOTE_RE = /^applied filters?\s*[:：]/i;

/**
 * 判斷「不是資料」的列：全公司 Total 列與檔尾篩選說明列。
 *
 * 為何要掃多過第一欄：
 *   * 不同匯出工具會把 Total 放喺第 1 或第 2 欄（第 1 欄留空）；
 *   * 真實檔（By SKU_ALLSKU_08Dec2026）嘅 Total 列 **SKU 欄有值 `9465`**，
 *     所以「SKU 空白就跳過」唔夠——一漏就會多一隻假 SKU，帶住全公司合計數字。
 * 只掃最前 3 欄，避免把描述／品牌叫 "Total" 的貨品誤殺。
 */
function isNonDataRow(cells: string[]): boolean {
  for (const c of cells.slice(0, 3)) {
    const t = c.trim();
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

/** 兩種讀取器共同產出的中間結構：表頭原文 + 逐列原文（index 對應 headers） */
interface RawGrid {
  sheetName?: string;
  headers: string[];
  rows: string[][];
}

/**
 * 讀取結果：成功回 grid；失敗要分得清「開唔到檔案」與「開到但搵唔到 By SKU 表頭」，
 * 否則用戶只會見到「無法讀取」而不知是格式不符還是檔案壞了。
 */
type ReadOutcome =
  | { grid: RawGrid }
  | { failure: 'unreadable' | 'no_header' };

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

/** XML 實體還原（供應商匯出會把 `>` `<` `&` 寫成 `&gt;` `&lt;` `&amp;`） */
const MAX_UNZIPPED_XML_BYTES = 20 * 1024 * 1024;

function decodeXmlEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number(dec);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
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
  // 大小寫不同（例如 No of Store Carry）時退回不分大小寫比對
  for (const a of aliases) {
    for (const [k, idx] of map.entries()) {
      if (k.toLowerCase() === a.toLowerCase()) return idx;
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

/** ── 讀取器 1：標準 Excel 檔（ExcelJS） ───────────────────────────── */
async function readGridViaExcelJs(buffer: Buffer): Promise<ReadOutcome> {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as never);
  } catch {
    return { failure: 'unreadable' };
  }
  if (!workbook.worksheets.length) return { failure: 'unreadable' };

  for (const ws of workbook.worksheets) {
    const width = Math.min(MAX_COLUMNS, Math.max(ws.columnCount, 1));
    let headerRowNum = 0;
    for (let r = 1; r <= Math.min(HEADER_SCAN_ROWS, ws.rowCount); r++) {
      const row = ws.getRow(r);
      const cells: string[] = [];
      for (let c = 1; c <= width; c++) cells.push(cellText(row.getCell(c)));
      if (isHeaderRow(cells)) {
        headerRowNum = r;
        break;
      }
    }
    if (!headerRowNum) continue;

    const headers: string[] = [];
    for (let c = 1; c <= width; c++) headers.push(cellText(ws.getRow(headerRowNum).getCell(c)));
    const rows: string[][] = [];
    ws.eachRow((row, rowNumber) => {
      if (rowNumber <= headerRowNum) return;
      const cells: string[] = [];
      let hasAny = false;
      for (let c = 1; c <= width; c++) {
        const t = cellText(row.getCell(c));
        if (t) hasAny = true;
        cells.push(t);
      }
      if (hasAny) rows.push(cells);
    });
    return { grid: { sheetName: ws.name, headers, rows } };
  }
  return { failure: 'no_header' };
}

/** ── 讀取器 2：供應商自動匯出（x: 前綴 namespace + inline string） ──────── */
const CELL_RE = /<(?:[A-Za-z_][\w.-]*:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?c>)/g;
const TEXT_RUN_RE = /<(?:[A-Za-z_][\w.-]*:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?t>/g;
const VALUE_RE = /<(?:[A-Za-z_][\w.-]*:)?v[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?v>/;

function columnIndexFromRef(ref: string): number | null {
  const letters = ref.match(/^([A-Za-z]+)/)?.[1];
  if (!letters) return null;
  let out = 0;
  for (const ch of letters.toUpperCase()) out = out * 26 + (ch.charCodeAt(0) - 64);
  return out - 1;
}

async function readGridFromExportXml(buffer: Buffer): Promise<ReadOutcome> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    return { failure: 'unreadable' };
  }
  const sheetParts = Object.keys(zip.files)
    .map((name) => ({ name, m: name.match(/^xl\/worksheets\/sheet(\d+)\.xml$/i) }))
    .filter((x): x is { name: string; m: RegExpMatchArray } => Boolean(x.m))
    .sort((a, b) => Number(a.m[1]) - Number(b.m[1]));
  const sheetPart = sheetParts[0];
  if (!sheetPart) return { failure: 'unreadable' };
  const sheetFile = zip.file(sheetPart.name);
  if (!sheetFile) return { failure: 'unreadable' };

  // 工作表名（前綴 namespace 亦要認得）
  let sheetName = '';
  const wbFile = zip.file('xl/workbook.xml');
  if (wbFile) {
    const wbXml = await wbFile.async('string');
    const m = wbXml.match(/<(?:[A-Za-z_][\w.-]*:)?sheet\b[^>]*\bname="([^"]*)"/);
    if (m) sheetName = decodeXmlEntities(m[1]!);
  }

  // sharedStrings 只在真的遇到 t="s" 時才載入（供應商匯出通常冇）
  let sharedStrings: string[] | null = null;
  const loadShared = async (): Promise<string[]> => {
    if (sharedStrings) return sharedStrings;
    const part = zip.file('xl/sharedStrings.xml');
    if (!part) return (sharedStrings = []);
    const xml = await part.async('string');
    if (Buffer.byteLength(xml, 'utf8') > MAX_UNZIPPED_XML_BYTES) {
      throw new Error('XML_TOO_LARGE');
    }
    sharedStrings = [...xml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?si>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?si>/g)]
      .map((m) => decodeXmlEntities(
        [...m[1]!.matchAll(/<(?:[A-Za-z_][\w.-]*:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?t>/g)]
          .map((t) => t[1]!).join(''),
      ));
    return sharedStrings;
  };

  const xml = await sheetFile.async('string');
  if (!xml || Buffer.byteLength(xml, 'utf8') > MAX_UNZIPPED_XML_BYTES) return { failure: 'unreadable' };

  // 逐列切開；`<row/>` 空列照樣略過，行號用 chunk 序號（≠ 原表行號，只作錯誤訊息參考）
  const rowChunks = xml.split(/<\/(?:[A-Za-z_][\w.-]*:)?row>/);
  let headers: string[] | null = null;
  const rawRows: string[][] = [];

  for (let i = 0; i < rowChunks.length; i++) {
    const chunk = rowChunks[i]!;
    if (!/<(?:[A-Za-z_][\w.-]*:)?c\b/.test(chunk)) continue;

    const cells: string[] = [];
    let seq = 0;
    for (const m of chunk.matchAll(CELL_RE)) {
      const attrs = m[1] ?? '';
      const inner = m[2] ?? '';
      const refM = attrs.match(/\br="([A-Za-z]+\d+)"/);
      const refCol = refM ? columnIndexFromRef(refM[1]!) : null;
      const col = refCol === null ? seq : refCol;
      seq = col + 1;
      if (col < 0 || col >= MAX_COLUMNS) continue;

      const type = attrs.match(/\bt="([^"]*)"/)?.[1] ?? '';
      let text = '';
      if (type === 'inlineStr') {
        text = decodeXmlEntities(
          [...inner.matchAll(TEXT_RUN_RE)].map((t) => t[1]!).join(''),
        );
      } else if (type === 's') {
        const idx = Number(VALUE_RE.exec(inner)?.[1] ?? '');
        let list: string[];
        try {
          list = await loadShared();
        } catch {
          return { failure: 'unreadable' };
        }
        text = (Number.isFinite(idx) ? list[idx] : '') ?? '';
      } else {
        text = decodeXmlEntities(VALUE_RE.exec(inner)?.[1] ?? '');
      }
      cells[col] = normalizeText(text);
    }

    if (headers === null) {
      if (isHeaderRow(cells)) {
        headers = cells;
      } else if (i >= HEADER_SCAN_ROWS) {
        return { failure: 'no_header' };
      }
      continue;
    }
    if (!cells.some((c) => c)) continue;
    rawRows.push(cells);
  }

  if (!headers) return { failure: 'no_header' };
  // 補齊欄數：逐列長短不一會令欄索引指到 undefined，統一補空字串
  let width = headers.length;
  for (const r of rawRows) {
    if (r.length > width) width = r.length;
  }
  while (headers.length < width) headers.push('');
  const rows = rawRows.map((r) => {
    const out = r.slice();
    while (out.length < width) out.push('');
    return out;
  });
  return { grid: { sheetName: sheetName || 'Export', headers, rows } };
}

/** 把 RawGrid 對應成匯總資料列（兩種讀取器共用同一套口徑） */
function mapGrid(grid: RawGrid, maxRows: number): ZeroSalesSkuSummaryParsed {
  const headers = grid.headers;
  const colIndex = new Map<string, number>();
  headers.forEach((h, i) => { if (h && !colIndex.has(h)) colIndex.set(h, i); });

  const cols: Record<string, number | undefined> = {};
  const missingRequired: string[] = [];
  for (const [key, aliases] of Object.entries(REQUIRED_HEADERS)) {
    const idx = pickColumn(colIndex, aliases);
    cols[key] = idx;
    if (idx === undefined) missingRequired.push(aliases[0]!);
  }
  if (missingRequired.length) {
    return {
      ok: false, sheetName: grid.sheetName, headers, totalRows: 0,
      errors: [{
        row: 1, field: 'header',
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

  for (const cells of grid.rows) {
    // 全公司 Total 列／檔尾「Applied filters」說明列：一定要剔除。
    // Total 列的 SKU 欄可能是有值（真實檔為 "9465"），只靠「SKU 空白」會漏。
    if (isNonDataRow(cells)) continue;
    const sku = readText(cells, 'sku').trim();
    if (!sku) continue;
    // 重複表頭列（有些匯出檔每頁重印表頭）
    if (sku === 'SKU') continue;

    totalRows++;
    if (totalRows > maxRows) {
      if (errors.length < 20) {
        errors.push({ row: totalRows, field: 'file', reason: `超出單次最多 ${maxRows} 行限制（此檔為全公司 SKU 清單，約 9,600 行；如持續出現請通知 RP Team）` });
      }
      continue;
    }
    if (seen.has(sku)) {
      if (errors.length < 20) errors.push({ row: totalRows, field: 'SKU', reason: `檔案內 SKU「${sku}」重複` });
      continue;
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
  }

  if (errors.length) {
    return { ok: false, sheetName: grid.sheetName, headers, totalRows, errors, missingOptional };
  }
  if (!rows.length) {
    return {
      ok: false, sheetName: grid.sheetName, headers, totalRows: 0, missingOptional,
      errors: [{ row: 1, field: 'file', reason: 'By SKU 檔案沒有任何 SKU 資料列' }],
    };
  }
  return { ok: true, sheetName: grid.sheetName, headers, totalRows, rows, missingOptional };
}

export async function parseZeroSalesSkuSummaryWorkbook(
  buffer: Buffer,
  maxRows: number,
): Promise<ZeroSalesSkuSummaryParsed> {
  const contentHash = hashFileContent(buffer);

  // 先試標準 Excel 格式；成功就直接用，避免對同一個大型檔案重複執行 JSZip 解析。
  // 開唔到（供應商自動匯出）或找不到表頭才走寬鬆讀取器；兩條路都失敗才報錯。
  const primary = await readGridViaExcelJs(buffer);
  let grid: RawGrid | undefined;
  let noHeader = false;
  if ('grid' in primary) {
    grid = primary.grid;
  } else {
    const fallback = await readGridFromExportXml(buffer);
    if ('grid' in fallback) {
      grid = fallback.grid;
    } else {
      noHeader = primary.failure === 'no_header' || fallback.failure === 'no_header';
    }
  }
  if (!grid) {
    if (noHeader) {
      return {
        ok: false, totalRows: 0, contentHash,
        errors: [{
          row: 1, field: 'header',
          reason: '找不到 By SKU 表頭：檔案要包含「SKU」與「No. of Shop Carry」兩欄，請確認是否為 I14 報表的 By SKU 檢視（不是 By Shop）',
        }],
      };
    }
    return {
      ok: false, totalRows: 0, contentHash,
      errors: [{
        row: 0, field: 'file',
        reason: '無法讀取此檔案（兩種讀取方式都失敗）。請確認是 .xlsx（不是 .xls／.csv／密碼保護或損壞檔案）',
      }],
    };
  }

  const result = mapGrid(grid, maxRows);
  return { ...result, contentHash };
}
