import ExcelJS from 'exceljs';
import { readFile, stat } from 'node:fs/promises';
import { openZipSource, ZipPartialUnsupportedError } from './zipPartial.js';
import { isValidIsoDate } from './validation.js';

export class S27ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'S27ParseError';
  }
}

/**
 * 已離職 Buyer 清單（上游 S27 報表仍殘留個別未轉交 SKU，GMROI 模組在匯入與查詢層自動剔除）。
 * 同時比對 Buyer 代碼與姓名，避免日後重用代碼時誤傷。
 */
export const S27_EXCLUDED_BUYER_LABELS: readonly string[] = ['128 - Kammi Yu'];

export function isExcludedS27Buyer(buyer: string | null | undefined): boolean {
  if (!buyer) return false;
  const normalized = buyer.trim();
  if (!normalized) return false;
  return /^128\s*[-–—]\s*.*kammi/i.test(normalized) || /^kammi\s+yu$/i.test(normalized);
}

/** PostgreSQL / PGlite WHERE predicate excluding resigned GMROI buyers (mirrors `isExcludedS27Buyer`). */
export const S27_EXCLUDED_BUYER_SQL_NOT =
  "NOT (btrim(COALESCE(buyer, '')) ~* '^128[[:space:]]*[-–—][[:space:]]*.*kammi' OR btrim(COALESCE(buyer, '')) ~* '^kammi[[:space:]]+yu$')";

export interface S27RetentionRow {
  tier: string;
  sku: number;
  totalShare: number | null;
  activeShare: number | null;
  pl: number;
  seasonal: number;
  sales12m: number;
  gp12m: number;
  annSales: number;
  salesShare: number | null;
  annGp: number;
  gpShare: number | null;
  gpPct: number | null;
  stockCost: number;
  stockShare: number | null;
  gmroi: number | null;
  shopGmroi: number | null;
  action: string;
}

export interface S27QuadrantRow {
  quadrant: string;
  sku: number;
  skuShare: number | null;
  annSales: number;
  salesShare: number | null;
  annGp: number;
  gpShare: number | null;
  gpPct: number | null;
  stockCost: number;
  stockShare: number | null;
  gmroi: number | null;
  poQty: number;
  advice: string;
}

export interface S27ProblemRow {
  level: string;
  sku: number;
  share: number | null;
  sales12m: number;
  salesShare: number | null;
  gp12m: number;
  gpPct: number | null;
  stockCost: number;
  stockShare: number | null;
  gmroi: number | null;
  avgScore: number | null;
  poQty: number;
  desc: string;
}

export interface S27QualityRow {
  item: string;
  sku: number;
  share: number | null;
  impact: string;
  action: string;
}

export interface S27AlertRow {
  type: string;
  rule: string;
  sku: number;
  stockCost: number;
  poQty: number;
  blockedQty: number;
  action: string;
}

export interface S27PlRow {
  group: string;
  totalSku: number;
  activeSku: number;
  annSales: number;
  salesShare: number | null;
  annGp: number;
  gpShare: number | null;
  gpPct: number | null;
  stockCost: number;
  stockShare: number | null;
  gmroi: number | null;
  shopGmroi: number | null;
  longTailShare: number | null;
}

export interface S27SstRow {
  sst: string;
  isPl: string;
  activeSku: number;
  annSales: number;
  salesShare: number | null;
  annGp: number;
  gpShare: number | null;
  gpPct: number | null;
  stockCost: number;
  gmroi: number | null;
  longTailShare: number | null;
}

export interface S27CateRow {
  mch1: string;
  totalSku: number;
  activeSku: number;
  plSku: number;
  plShare: number | null;
  annSales: number;
  salesShare: number | null;
  annGp: number;
  gpShare: number | null;
  gpPct: number | null;
  stockCost: number;
  gmroi: number | null;
  shopGmroi: number | null;
  longTailSku: number;
  idealMin: number;
  idealMax: number;
  cutCount: number;
  cutPct: number | null;
  p1: number;
  p2: number;
  probStock: number;
  advice: string;
}

export interface S27Mch2Row {
  mch1: string;
  mch2: string;
  activeSku: number;
  annSales: number;
  annGp: number;
  gpPct: number | null;
  stockCost: number;
  gmroi: number | null;
  longTailSku: number;
  idealMin: number;
  idealMax: number;
  cutCount: number;
  cutPct: number | null;
  p1: number;
  p2: number;
  probStock: number;
  advice: string;
}

export interface S27OverlapRow {
  mch1: string;
  mch2: string;
  func: string;
  band: string;
  activeSku: number;
  coreSku: number;
  longTailSku: number;
  longTailPct: number | null;
  annSales: number;
  gpPct: number | null;
  stockCost: number;
  gmroi: number | null;
  status: string;
}

export interface S27BrandRow {
  brand: string;
  totalSku: number;
  activeSku: number;
  coreSku: number;
  longTailSku: number;
  longTailPct: number | null;
  p1: number;
  p2: number;
  probStock: number;
  annSales: number;
  salesShare: number | null;
  annGp: number;
  gpPct: number | null;
  stockCost: number;
  gmroi: number | null;
  poQty: number;
  alertSku: number;
  advice: string;
}

export interface S27AdjSstRow {
  adjSst: string;
  isPl: string;
  activeSku: number;
  annSales: number;
  salesShare: number | null;
  annGp: number;
  gpShare: number | null;
  gpPct: number | null;
  stockCost: number;
  gmroi: number | null;
  longTailShare: number | null;
}

export interface S27BuyerRow {
  buyer: string;
  activeSku: number;
  coreSku: number;
  longTailSku: number;
  longTailPct: number | null;
  longTailStock: number;
  p1: number;
  p2: number;
  probStock: number;
  sales12m: number;
  gp12m: number;
  gpPct: number | null;
  stockCost: number;
  gmroi: number | null;
  shopGmroi: number | null;
}

export interface S27SummaryJson {
  retention: S27RetentionRow[];
  quadrants: S27QuadrantRow[];
  problems: S27ProblemRow[];
  quality: S27QualityRow[];
  alerts: S27AlertRow[];
  plSummary: S27PlRow[];
  sstSummary: S27SstRow[];
  adjSst?: S27AdjSstRow[];
  buyers?: S27BuyerRow[];
  cates: S27CateRow[];
  mch2s: S27Mch2Row[];
  overlaps: S27OverlapRow[];
  brands: S27BrandRow[];
}

export interface S27SkuInput {
  sku: string;
  brand: string;
  desc_text: string;
  buyer: string;
  is_pl: boolean;
  mch1: string;
  mch2: string;
  tier: string;
  quadrant: string;
  prob_level: string;
  score: number | null;
  main_prob: string;
  alert_tag: string;
  sales_12m: number | null;
  gp_12m: number | null;
  gp_pct: number | null;
  stock_cost: number | null;
  gmroi: number | null;
  shop_gmroi: number | null;
  po_qty: number;
  blocked_qty: number;
  turndays: number | null;
  extra_json: Record<string, unknown>;
}

export interface S27ParsedWorkbook {
  reportDate: string | null;
  periodLabel: string;
  recent3mLabel: string;
  kpis: {
    totalSku: number;
    activeSku: number;
    idealMin: number;
    idealMax: number;
    cutCount: number;
    annSales: number;
    annGp: number;
    gpPct: number | null;
    stockCost: number;
    gmroi: number | null;
    shopGmroi: number | null;
    p1Count: number;
    p2Count: number;
    probStock: number;
    sickCoreCount: number;
    poAlertSku: number;
    poAlertQty: number;
  };
  summary: S27SummaryJson;
  skus: S27SkuInput[];
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    const obj = v as { result?: unknown; text?: unknown; richText?: Array<{ text: string }> };
    if (obj.result !== undefined) return cellText(obj.result);
    if (obj.text !== undefined) return String(obj.text).trim();
    if (Array.isArray(obj.richText)) return obj.richText.map((r) => r.text).join('').trim();
  }
  return String(v).trim();
}

function cellNum(v: unknown, decimals?: number): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'object') {
    const obj = v as { result?: unknown };
    if (obj.result !== undefined) return cellNum(obj.result, decimals);
  }
  let raw: number;
  if (typeof v === 'number') {
    raw = v;
  } else {
    const cleaned = String(v).replace(/,/g, '').trim();
    if (!cleaned) return null;
    raw = Number(cleaned);
  }
  if (!Number.isFinite(raw)) return null;
  if (decimals === undefined) return raw;
  const factor = 10 ** decimals;
  return Math.round(raw * factor) / factor;
}

function cellInt(v: unknown): number {
  const n = cellNum(v, 0);
  return n === null ? 0 : Math.round(n);
}

function rowToArray(row: ExcelJS.Row): unknown[] {
  const raw = row.values;
  if (!Array.isArray(raw)) return [];
  // ExcelJS row.values is 1-indexed (index 0 is undefined)
  return raw.slice(1);
}

function buildHeaderMap(arr: unknown[]): Map<string, number> {
  const m = new Map<string, number>();
  arr.forEach((v, idx) => {
    const k = cellText(v);
    if (k && !m.has(k)) m.set(k, idx);
  });
  return m;
}

function getByAlias(arr: unknown[], map: Map<string, number>, aliases: string[]): unknown {
  for (const a of aliases) {
    const idx = map.get(a);
    if (idx !== undefined) return arr[idx];
  }
  // Substring fallback for minor header wording changes
  for (const a of aliases) {
    for (const [k, idx] of map.entries()) {
      if (k.includes(a)) return arr[idx];
    }
  }
  return undefined;
}

const MONTH_MAP: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

export function inferDateFromFilename(filename: string): string | null {
  const iso = filename.match(/(20\d{2})[-_](\d{2})[-_](\d{2})/);
  if (iso) {
    const candidate = `${iso[1]}-${iso[2]}-${iso[3]}`;
    return isValidIsoDate(candidate) ? candidate : null;
  }
  const dmy = filename.match(/(\d{1,2})(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)(20\d{2})/i);
  if (dmy) {
    const dd = dmy[1]!.padStart(2, '0');
    const mm = MONTH_MAP[dmy[2]!.toLowerCase()];
    if (mm) {
      const candidate = `${dmy[3]}-${mm}-${dd}`;
      return isValidIsoDate(candidate) ? candidate : null;
    }
  }
  return null;
}

function isRowEmpty(arr: unknown[]): boolean {
  return arr.every((v) => v === null || v === undefined || cellText(v) === '');
}

/**
 * Streams an S27 Company SKU Assortment & GMROI .xlsx file from disk using
 * ExcelJS WorkbookReader (low RAM, ~1.2s for 9,643 SKUs / 13 sheets).
 */
/**
 * Reads xl/workbook.xml and xl/_rels/workbook.xml.rels via JSZip to map each
 * worksheet file number (sheet1.xml => 1, sheet2.xml => 2, ...) to its real
 * Excel tab name. Necessary because ExcelJS WorkbookReader emits generic
 * "Sheet1".."SheetN" names when xl/workbook.xml appears later in the ZIP.
 */
async function readWorkbookXmlParts(filePath: string): Promise<{ wbXml?: string; relsXml?: string }> {
  try {
    const archive = await openZipSource(filePath);
    try {
      const wbXml = await archive.readEntryUtf8('xl/workbook.xml', 2 * 1024 * 1024) ?? undefined;
      const relsXml = await archive.readEntryUtf8('xl/_rels/workbook.xml.rels', 2 * 1024 * 1024) ?? undefined;
      return { wbXml, relsXml };
    } finally {
      await archive.close();
    }
  } catch (err) {
    if (!(err instanceof ZipPartialUnsupportedError)) throw err;
    const JSZip = (await import('jszip')).default;
    const buf = await readFile(filePath);
    const zip = await JSZip.loadAsync(buf);
    const wbXml = await zip.file('xl/workbook.xml')?.async('string');
    const relsXml = await zip.file('xl/_rels/workbook.xml.rels')?.async('string');
    return { wbXml, relsXml };
  }
}

async function readSheetNameMap(filePath: string): Promise<Map<number, string>> {
  const { wbXml, relsXml } = await readWorkbookXmlParts(filePath);
  const map = new Map<number, string>();
  if (!wbXml || !relsXml) return map;

  const rIdToSheetNum = new Map<string, number>();
  for (const m of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
    const tag = m[0];
    const idM = tag.match(/\bId="([^"]+)"/);
    const tgtM = tag.match(/\bTarget="([^"]+)"/);
    if (!idM || !tgtM) continue;
    const sheetNumM = tgtM[1]!.match(/sheet(\d+)\.xml$/i);
    if (sheetNumM) rIdToSheetNum.set(idM[1]!, Number(sheetNumM[1]!));
  }

  for (const m of wbXml.matchAll(/<sheet\b[^>]*>/g)) {
    const tag = m[0];
    const nameM = tag.match(/\bname="([^"]+)"/);
    const rIdM = tag.match(/\br:id="([^"]+)"/);
    if (!nameM || !rIdM) continue;
    const sheetNum = rIdToSheetNum.get(rIdM[1]!);
    if (sheetNum !== undefined) {
      const decoded = nameM[1]!
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
      map.set(sheetNum, decoded.trim());
    }
  }
  return map;
}

export function mapAdjSst(sst: string): string {
  const s = sst.trim();
  if (s.startsWith('01')) return '01 - Local';
  if (s.startsWith('02')) return '02 - Parallel Import';
  if (s.startsWith('03')) return '03 - Private Label';
  if (s.startsWith('04')) return '04 - Sole Agent';
  if (s.startsWith('05')) return '05 - Para-Prem';
  if (s.startsWith('08')) return '08 - Exclusive';
  return s || '其他';
}

export function buildAdjSstSummary(sstSummary: S27SstRow[]): S27AdjSstRow[] {
  const groups = new Map<
    string,
    { isPl: string; activeSku: number; annSales: number; annGp: number; stockCost: number; ltWeighted: number }
  >();
  let totalSales = 0;
  let totalGp = 0;

  for (const r of sstSummary) {
    if (r.sst === '總計') continue;
    const key = mapAdjSst(r.sst);
    totalSales += r.annSales || 0;
    totalGp += r.annGp || 0;
    const g = groups.get(key) ?? {
      isPl: r.isPl,
      activeSku: 0,
      annSales: 0,
      annGp: 0,
      stockCost: 0,
      ltWeighted: 0,
    };
    g.activeSku += r.activeSku || 0;
    g.annSales += r.annSales || 0;
    g.annGp += r.annGp || 0;
    g.stockCost += r.stockCost || 0;
    g.ltWeighted += (r.activeSku || 0) * (r.longTailShare || 0);
    if (r.isPl === '是') g.isPl = '是';
    groups.set(key, g);
  }

  return [...groups.entries()]
    .map(([adjSst, g]) => ({
      adjSst,
      isPl: g.isPl,
      activeSku: g.activeSku,
      annSales: Math.round(g.annSales * 100) / 100,
      salesShare: totalSales > 0 ? Math.round((g.annSales / totalSales) * 10000) / 10000 : null,
      annGp: Math.round(g.annGp * 100) / 100,
      gpShare: totalGp > 0 ? Math.round((g.annGp / totalGp) * 10000) / 10000 : null,
      gpPct: g.annSales > 0 ? Math.round((g.annGp / g.annSales) * 10000) / 10000 : null,
      stockCost: Math.round(g.stockCost * 100) / 100,
      gmroi: g.stockCost > 0 ? Math.round((g.annGp / g.stockCost) * 100) / 100 : null,
      longTailShare: g.activeSku > 0 ? Math.round((g.ltWeighted / g.activeSku) * 10000) / 10000 : null,
    }))
    .sort((a, b) => b.annSales - a.annSales);
}

export async function parseS27WorkbookFile(
  filePath: string,
  originalFilename = '',
): Promise<S27ParsedWorkbook> {
  let reportDate: string | null = null;
  let periodLabel = '';
  let recent3mLabel = '';

  const summary: S27SummaryJson = {
    retention: [],
    quadrants: [],
    problems: [],
    quality: [],
    alerts: [],
    plSummary: [],
    sstSummary: [],
    adjSst: [],
    buyers: [],
    cates: [],
    mch2s: [],
    overlaps: [],
    brands: [],
  };
  const skus: S27SkuInput[] = [];
  const seenSheets = new Set<string>();

  const fileInfo = await stat(filePath);
  const useDomForSmallFile = fileInfo.size < 1024 * 1024;

  async function* iterateWorksheets(): AsyncGenerator<{ name: string; rows: AsyncIterable<unknown[]> | Iterable<unknown[]> }> {
    if (useDomForSmallFile) {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.readFile(filePath);
      for (const ws of wb.worksheets) {
        const rows: unknown[][] = [];
        ws.eachRow({ includeEmpty: true }, (row) => {
          rows.push(rowToArray(row));
        });
        yield { name: ws.name.trim(), rows };
      }
      return;
    }

    const sheetNameMap = await readSheetNameMap(filePath);
    const reader = new ExcelJS.stream.xlsx.WorkbookReader(filePath, {
      sharedStrings: 'cache',
      worksheets: 'emit',
    });
    // Guard against ExcelJS 4.4.0 bug when xl/_rels/workbook.xml.rels precedes xl/workbook.xml in the ZIP
    (reader as unknown as { model?: { sheets: unknown[] } }).model ??= { sheets: [] };

    for await (const worksheet of reader) {
      const wsAny = worksheet as unknown as { id?: number | string; name?: string };
      const wsId = Number(wsAny.id);
      const name = (Number.isFinite(wsId) ? sheetNameMap.get(wsId) : undefined)
        ?? String(wsAny.name ?? '').trim();
      async function* rowGen() {
        for await (const row of worksheet) {
          yield rowToArray(row);
        }
      }
      yield { name, rows: rowGen() };
    }
  }

  try {
    for await (const { name, rows: rowIter } of iterateWorksheets()) {
      seenSheets.add(name);

      if (name === '說明') {
      for await (const arr of rowIter) {
        const joined = arr.map(cellText).filter(Boolean).join(' ');
        if (!reportDate) {
          const m = joined.match(/基準日\s*(20\d{2}-\d{2}-\d{2})/);
          if (m) reportDate = m[1]!;
        }
        if (!periodLabel && joined.includes('全年：')) {
          const m = joined.match(/全年：([^；）]+)/);
          if (m) periodLabel = m[1]!.trim();
        }
        if (!recent3mLabel && joined.includes('近 3 個月趨勢：')) {
          const m = joined.match(/近 3 個月趨勢：([^；）]+)/);
          if (m) recent3mLabel = m[1]!.trim();
        }
      }
      continue;
    }

    if (name === '保留分級 Summary') {
      let mode: 'none' | 'retention' | 'quadrant' | 'buyer' = 'none';
      let hMap = new Map<string, number>();
      for await (const arr of rowIter) {
        if (isRowEmpty(arr)) {
          if (mode === 'retention' && summary.retention.length > 0) mode = 'none';
          if (mode === 'quadrant' && summary.quadrants.length > 0) mode = 'none';
          if (mode === 'buyer' && (summary.buyers?.length ?? 0) > 0) mode = 'none';
          continue;
        }
        const first = cellText(arr[0]);
        if (first === '保留分級' && summary.retention.length === 0) {
          mode = 'retention';
          hMap = buildHeaderMap(arr);
          continue;
        }
        if (first === '管理處置象限' && summary.quadrants.length === 0) {
          mode = 'quadrant';
          hMap = buildHeaderMap(arr);
          continue;
        }
        if (first === 'Buyer' && (summary.buyers?.length ?? 0) === 0) {
          mode = 'buyer';
          hMap = buildHeaderMap(arr);
          continue;
        }
        if (mode === 'retention') {
          if (!first || first.startsWith('②')) {
            mode = 'none';
            continue;
          }
          summary.retention.push({
            tier: first,
            sku: cellInt(getByAlias(arr, hMap, ['SKU 數'])),
            totalShare: cellNum(getByAlias(arr, hMap, ['佔總 SKU %']), 4),
            activeShare: cellNum(getByAlias(arr, hMap, ['佔實質活躍 %']), 4),
            pl: cellInt(getByAlias(arr, hMap, ['Private Label 數'])),
            seasonal: cellInt(getByAlias(arr, hMap, ['季節品數'])),
            sales12m: cellNum(getByAlias(arr, hMap, ['12M 實際 Net Sales']), 2) ?? 0,
            gp12m: cellNum(getByAlias(arr, hMap, ['12M 實際 GP$']), 2) ?? 0,
            annSales: cellNum(getByAlias(arr, hMap, ['年化 Net Sales (12M)']), 2) ?? 0,
            salesShare: cellNum(getByAlias(arr, hMap, ['銷售佔比 %']), 4),
            annGp: cellNum(getByAlias(arr, hMap, ['年化 GP$ (12M)']), 2) ?? 0,
            gpShare: cellNum(getByAlias(arr, hMap, ['毛利佔比 %']), 4),
            gpPct: cellNum(getByAlias(arr, hMap, ['毛利率 GP%']), 4),
            stockCost: cellNum(getByAlias(arr, hMap, ['全線存貨成本']), 2) ?? 0,
            stockShare: cellNum(getByAlias(arr, hMap, ['存貨成本佔比 %']), 4),
            gmroi: cellNum(getByAlias(arr, hMap, ['全線 GMROI (含倉庫)']), 2),
            shopGmroi: cellNum(getByAlias(arr, hMap, ['店舖 GMROI (對照)']), 2),
            action: cellText(getByAlias(arr, hMap, ['管理行動建議'])),
          });
          if (first === '總計') mode = 'none';
        } else if (mode === 'quadrant') {
          if (!first || first.startsWith('③')) {
            mode = 'none';
            continue;
          }
          summary.quadrants.push({
            quadrant: first,
            sku: cellInt(getByAlias(arr, hMap, ['SKU 數'])),
            skuShare: cellNum(getByAlias(arr, hMap, ['佔總 SKU %']), 4),
            annSales: cellNum(getByAlias(arr, hMap, ['年化 Net Sales (12M)']), 2) ?? 0,
            salesShare: cellNum(getByAlias(arr, hMap, ['銷售佔比 %']), 4),
            annGp: cellNum(getByAlias(arr, hMap, ['年化 GP$ (12M)']), 2) ?? 0,
            gpShare: cellNum(getByAlias(arr, hMap, ['毛利佔比 %']), 4),
            gpPct: cellNum(getByAlias(arr, hMap, ['毛利率 GP%']), 4),
            stockCost: cellNum(getByAlias(arr, hMap, ['全線存貨成本']), 2) ?? 0,
            stockShare: cellNum(getByAlias(arr, hMap, ['存貨佔比 %', '存貨成本佔比 %']), 4),
            gmroi: cellNum(getByAlias(arr, hMap, ['全線 GMROI (含倉庫)']), 2),
            poQty: cellInt(getByAlias(arr, hMap, ['涉及在途採購單件數'])),
            advice: cellText(getByAlias(arr, hMap, ['管理處置建議'])),
          });
          if (first === '總計') mode = 'none';
        } else if (mode === 'buyer') {
          if (!first || first.startsWith('④') || first === '總計') {
            mode = 'none';
            continue;
          }
          if (isExcludedS27Buyer(first)) continue;
          summary.buyers!.push({
            buyer: first,
            activeSku: cellInt(getByAlias(arr, hMap, ['實質活躍 SKU 數'])),
            coreSku: cellInt(getByAlias(arr, hMap, ['核心保留'])),
            longTailSku: cellInt(getByAlias(arr, hMap, ['長尾精簡候選'])),
            longTailPct: cellNum(getByAlias(arr, hMap, ['長尾佔活躍 %']), 4),
            longTailStock: cellNum(getByAlias(arr, hMap, ['長尾全線存貨成本']), 2) ?? 0,
            p1: cellInt(getByAlias(arr, hMap, ['P1 嚴重數'])),
            p2: cellInt(getByAlias(arr, hMap, ['P2 優先數'])),
            probStock: cellNum(getByAlias(arr, hMap, ['問題存貨成本']), 2) ?? 0,
            sales12m: 0,
            gp12m: 0,
            gpPct: null,
            stockCost: 0,
            gmroi: cellNum(getByAlias(arr, hMap, ['全線 GMROI (含倉庫)']), 2),
            shopGmroi: null,
          });
        }
      }
      continue;
    }

    if (name === '問題 SKU 分析') {
      let active = false;
      let hMap = new Map<string, number>();
      for await (const arr of rowIter) {
        if (isRowEmpty(arr)) {
          if (active && summary.problems.length > 0) active = false;
          continue;
        }
        const first = cellText(arr[0]);
        if (first === '問題等級' && summary.problems.length === 0) {
          active = true;
          hMap = buildHeaderMap(arr);
          continue;
        }
        if (active) {
          summary.problems.push({
            level: first,
            sku: cellInt(getByAlias(arr, hMap, ['SKU 數'])),
            share: cellNum(getByAlias(arr, hMap, ['佔已評分 SKU %']), 4),
            sales12m: cellNum(getByAlias(arr, hMap, ['12M Net Sales']), 2) ?? 0,
            salesShare: cellNum(getByAlias(arr, hMap, ['銷售佔比 %']), 4),
            gp12m: cellNum(getByAlias(arr, hMap, ['12M GP$']), 2) ?? 0,
            gpPct: cellNum(getByAlias(arr, hMap, ['毛利率 GP%']), 4),
            stockCost: cellNum(getByAlias(arr, hMap, ['全線存貨成本']), 2) ?? 0,
            stockShare: cellNum(getByAlias(arr, hMap, ['存貨佔比 %']), 4),
            gmroi: cellNum(getByAlias(arr, hMap, ['全線 GMROI (含倉庫)']), 2),
            avgScore: cellNum(getByAlias(arr, hMap, ['平均問題分數']), 1),
            poQty: cellInt(getByAlias(arr, hMap, ['涉及在途採購單件數'])),
            desc: cellText(getByAlias(arr, hMap, ['等級定義與行動節奏'])),
          });
          if (first === '總計') active = false;
        }
      }
      continue;
    }

    if (name === '數據質素檢查') {
      let active = false;
      let hMap = new Map<string, number>();
      for await (const arr of rowIter) {
        if (isRowEmpty(arr)) {
          if (active && summary.quality.length > 0) active = false;
          continue;
        }
        const first = cellText(arr[0]);
        if (first === '檢查項目' && summary.quality.length === 0) {
          active = true;
          hMap = buildHeaderMap(arr);
          continue;
        }
        if (active) {
          if (first.startsWith('②')) {
            active = false;
            continue;
          }
          summary.quality.push({
            item: first,
            sku: cellInt(getByAlias(arr, hMap, ['涉及 SKU 數'])),
            share: cellNum(getByAlias(arr, hMap, ['佔全部 SKU %']), 4),
            impact: cellText(getByAlias(arr, hMap, ['影響'])),
            action: cellText(getByAlias(arr, hMap, ['建議行動'])),
          });
        }
      }
      continue;
    }

    if (name === '採購行動警示清單') {
      let active = false;
      let hMap = new Map<string, number>();
      for await (const arr of rowIter) {
        if (isRowEmpty(arr)) {
          if (active && summary.alerts.length > 0) active = false;
          continue;
        }
        const first = cellText(arr[0]);
        if (first === '警示類別' && summary.alerts.length === 0) {
          active = true;
          hMap = buildHeaderMap(arr);
          continue;
        }
        if (active) {
          summary.alerts.push({
            type: first,
            rule: cellText(getByAlias(arr, hMap, ['觸發條件說明'])),
            sku: cellInt(getByAlias(arr, hMap, ['涉及 SKU 數'])),
            stockCost: cellNum(getByAlias(arr, hMap, ['涉及全線存貨成本']), 2) ?? 0,
            poQty: cellInt(getByAlias(arr, hMap, ['涉及在途採購單件數'])),
            blockedQty: cellInt(getByAlias(arr, hMap, ['涉及倉庫鎖定件數'])),
            action: cellText(getByAlias(arr, hMap, ['建議行動'])),
          });
          if (first.startsWith('總計')) active = false;
        }
      }
      continue;
    }

    if (name === 'Source Sub Type 分析') {
      let mode: 'none' | 'pl' | 'sst' = 'none';
      let hMap = new Map<string, number>();
      for await (const arr of rowIter) {
        if (isRowEmpty(arr)) {
          if (mode !== 'none') mode = 'none';
          continue;
        }
        const first = cellText(arr[0]);
        if (first === 'Private Label 分類' && summary.plSummary.length === 0) {
          mode = 'pl';
          hMap = buildHeaderMap(arr);
          continue;
        }
        if (first === 'Source Sub Type' && summary.sstSummary.length === 0) {
          mode = 'sst';
          hMap = buildHeaderMap(arr);
          continue;
        }
        if (mode === 'pl') {
          summary.plSummary.push({
            group: first,
            totalSku: cellInt(getByAlias(arr, hMap, ['總主檔 SKU 數'])),
            activeSku: cellInt(getByAlias(arr, hMap, ['實質活躍 SKU 數'])),
            annSales: cellNum(getByAlias(arr, hMap, ['年化 Net Sales (12M)']), 2) ?? 0,
            salesShare: cellNum(getByAlias(arr, hMap, ['銷售佔比 %']), 4),
            annGp: cellNum(getByAlias(arr, hMap, ['年化 GP$ (12M)']), 2) ?? 0,
            gpShare: cellNum(getByAlias(arr, hMap, ['毛利佔比 %']), 4),
            gpPct: cellNum(getByAlias(arr, hMap, ['毛利率 GP%']), 4),
            stockCost: cellNum(getByAlias(arr, hMap, ['全線存貨成本']), 2) ?? 0,
            stockShare: cellNum(getByAlias(arr, hMap, ['存貨成本佔比 %']), 4),
            gmroi: cellNum(getByAlias(arr, hMap, ['全線 GMROI (含倉庫)']), 2),
            shopGmroi: cellNum(getByAlias(arr, hMap, ['店舖 GMROI (對照)']), 2),
            longTailShare: cellNum(getByAlias(arr, hMap, ['長尾佔活躍 %']), 4),
          });
          if (first === '總計') mode = 'none';
        } else if (mode === 'sst') {
          summary.sstSummary.push({
            sst: first,
            isPl: cellText(getByAlias(arr, hMap, ['是否 Private Label'])),
            activeSku: cellInt(getByAlias(arr, hMap, ['實質活躍 SKU 數'])),
            annSales: cellNum(getByAlias(arr, hMap, ['年化 Net Sales (12M)']), 2) ?? 0,
            salesShare: cellNum(getByAlias(arr, hMap, ['銷售佔比 %']), 4),
            annGp: cellNum(getByAlias(arr, hMap, ['年化 GP$ (12M)']), 2) ?? 0,
            gpShare: cellNum(getByAlias(arr, hMap, ['毛利佔比 %']), 4),
            gpPct: cellNum(getByAlias(arr, hMap, ['毛利率 GP%']), 4),
            stockCost: cellNum(getByAlias(arr, hMap, ['全線存貨成本']), 2) ?? 0,
            gmroi: cellNum(getByAlias(arr, hMap, ['全線 GMROI (含倉庫)']), 2),
            longTailShare: cellNum(getByAlias(arr, hMap, ['長尾佔活躍 %']), 4),
          });
          if (first === '總計') mode = 'none';
        }
      }
      continue;
    }

    if (name === 'Cate 理想數量 (MCH1)') {
      let active = false;
      let hMap = new Map<string, number>();
      for await (const arr of rowIter) {
        if (isRowEmpty(arr)) {
          if (active && summary.cates.length > 0) active = false;
          continue;
        }
        const first = cellText(arr[0]);
        if (first === 'MCH1' && summary.cates.length === 0) {
          active = true;
          hMap = buildHeaderMap(arr);
          continue;
        }
        if (active) {
          summary.cates.push({
            mch1: first,
            totalSku: cellInt(getByAlias(arr, hMap, ['總主檔 SKU 數'])),
            activeSku: cellInt(getByAlias(arr, hMap, ['實質活躍 SKU 數'])),
            plSku: cellInt(getByAlias(arr, hMap, ['Private Label 活躍數'])),
            plShare: cellNum(getByAlias(arr, hMap, ['Private Label 佔比 %']), 4),
            annSales: cellNum(getByAlias(arr, hMap, ['年化 Net Sales (12M)']), 2) ?? 0,
            salesShare: cellNum(getByAlias(arr, hMap, ['銷售佔比 %']), 4),
            annGp: cellNum(getByAlias(arr, hMap, ['年化 GP$ (12M)']), 2) ?? 0,
            gpShare: cellNum(getByAlias(arr, hMap, ['毛利佔比 %']), 4),
            gpPct: cellNum(getByAlias(arr, hMap, ['毛利率 GP%']), 4),
            stockCost: cellNum(getByAlias(arr, hMap, ['全線存貨成本']), 2) ?? 0,
            gmroi: cellNum(getByAlias(arr, hMap, ['全線 GMROI (含倉庫)']), 2),
            shopGmroi: cellNum(getByAlias(arr, hMap, ['店舖 GMROI (對照)']), 2),
            longTailSku: cellInt(getByAlias(arr, hMap, ['長尾精簡候選'])),
            idealMin: cellInt(getByAlias(arr, hMap, ['建議理想 SKU 下限', '理想 SKU 下限'])),
            idealMax: cellInt(getByAlias(arr, hMap, ['建議理想 SKU 上限', '理想 SKU 上限'])),
            cutCount: cellInt(getByAlias(arr, hMap, ['建議精簡 SKU 數 (按上限)', '建議精簡'])),
            cutPct: cellNum(getByAlias(arr, hMap, ['建議精簡幅度 % (按上限)', '精簡比率']), 4),
            p1: cellInt(getByAlias(arr, hMap, ['P1 嚴重數'])),
            p2: cellInt(getByAlias(arr, hMap, ['P2 優先數'])),
            probStock: cellNum(getByAlias(arr, hMap, ['問題存貨成本']), 2) ?? 0,
            advice: cellText(getByAlias(arr, hMap, ['管理行動建議'])),
          });
          if (first === '總計') active = false;
        }
      }
      continue;
    }

    if (name === 'MCH 理想數量 (MCH2)') {
      let active = false;
      let hMap = new Map<string, number>();
      for await (const arr of rowIter) {
        if (isRowEmpty(arr)) {
          if (active && summary.mch2s.length > 0) active = false;
          continue;
        }
        const first = cellText(arr[0]);
        if (first === 'MCH1' && summary.mch2s.length === 0) {
          active = true;
          hMap = buildHeaderMap(arr);
          continue;
        }
        if (active) {
          const mch2 = cellText(getByAlias(arr, hMap, ['MCH2']));
          if (first === '總計' || mch2 === '總計') {
            active = false;
            continue;
          }
          summary.mch2s.push({
            mch1: first,
            mch2,
            activeSku: cellInt(getByAlias(arr, hMap, ['實質活躍 SKU 數'])),
            annSales: cellNum(getByAlias(arr, hMap, ['年化 Net Sales (12M)']), 2) ?? 0,
            annGp: cellNum(getByAlias(arr, hMap, ['年化 GP$ (12M)']), 2) ?? 0,
            gpPct: cellNum(getByAlias(arr, hMap, ['毛利率 GP%']), 4),
            stockCost: cellNum(getByAlias(arr, hMap, ['全線存貨成本']), 2) ?? 0,
            gmroi: cellNum(getByAlias(arr, hMap, ['全線 GMROI (含倉庫)']), 2),
            longTailSku: cellInt(getByAlias(arr, hMap, ['長尾精簡候選'])),
            idealMin: cellInt(getByAlias(arr, hMap, ['建議理想 SKU 下限', '理想 SKU 下限'])),
            idealMax: cellInt(getByAlias(arr, hMap, ['建議理想 SKU 上限', '理想 SKU 上限'])),
            cutCount: cellInt(getByAlias(arr, hMap, ['建議精簡 SKU 數 (按上限)', '建議精簡'])),
            cutPct: cellNum(getByAlias(arr, hMap, ['建議精簡幅度 % (按上限)', '精簡比率']), 4),
            p1: cellInt(getByAlias(arr, hMap, ['P1 嚴重數'])),
            p2: cellInt(getByAlias(arr, hMap, ['P2 優先數'])),
            probStock: cellNum(getByAlias(arr, hMap, ['問題存貨成本']), 2) ?? 0,
            advice: cellText(getByAlias(arr, hMap, ['管理行動建議'])),
          });
        }
      }
      continue;
    }

    if (name === '價格帶與功能重疊') {
      let active = false;
      let hMap = new Map<string, number>();
      for await (const arr of rowIter) {
        if (isRowEmpty(arr)) {
          if (active && summary.overlaps.length > 0) active = false;
          continue;
        }
        const first = cellText(arr[0]);
        if (first === 'MCH1' && summary.overlaps.length === 0) {
          active = true;
          hMap = buildHeaderMap(arr);
          continue;
        }
        if (active && summary.overlaps.length < 60) {
          summary.overlaps.push({
            mch1: first,
            mch2: cellText(getByAlias(arr, hMap, ['MCH2'])),
            func: cellText(getByAlias(arr, hMap, ['Function'])),
            band: cellText(getByAlias(arr, hMap, ['價格帶'])),
            activeSku: cellInt(getByAlias(arr, hMap, ['實質活躍 SKU 數'])),
            coreSku: cellInt(getByAlias(arr, hMap, ['核心保留數'])),
            longTailSku: cellInt(getByAlias(arr, hMap, ['長尾精簡候選數'])),
            longTailPct: cellNum(getByAlias(arr, hMap, ['長尾佔活躍 %']), 4),
            annSales: cellNum(getByAlias(arr, hMap, ['年化 Net Sales (12M)']), 2) ?? 0,
            gpPct: cellNum(getByAlias(arr, hMap, ['毛利率 GP%']), 4),
            stockCost: cellNum(getByAlias(arr, hMap, ['全線存貨成本']), 2) ?? 0,
            gmroi: cellNum(getByAlias(arr, hMap, ['全線 GMROI (含倉庫)']), 2),
            status: cellText(getByAlias(arr, hMap, ['同質化擁擠評估'])),
          });
        }
      }
      continue;
    }

    if (name === 'Brand 與供應商分析') {
      let active = false;
      let hMap = new Map<string, number>();
      for await (const arr of rowIter) {
        if (isRowEmpty(arr)) {
          if (active && summary.brands.length > 0) active = false;
          continue;
        }
        const first = cellText(arr[0]);
        if (first === 'Brand' && summary.brands.length === 0) {
          active = true;
          hMap = buildHeaderMap(arr);
          continue;
        }
        if (active) {
          if (first.startsWith('②') || first === 'Major Vendor') {
            active = false;
            continue;
          }
          if (summary.brands.length < 100) {
            summary.brands.push({
              brand: first,
              totalSku: cellInt(getByAlias(arr, hMap, ['總 SKU 數'])),
              activeSku: cellInt(getByAlias(arr, hMap, ['實質活躍 SKU 數'])),
              coreSku: cellInt(getByAlias(arr, hMap, ['核心保留數'])),
              longTailSku: cellInt(getByAlias(arr, hMap, ['長尾精簡候選數'])),
              longTailPct: cellNum(getByAlias(arr, hMap, ['長尾佔活躍 %']), 4),
              p1: cellInt(getByAlias(arr, hMap, ['P1 嚴重數'])),
              p2: cellInt(getByAlias(arr, hMap, ['P2 優先數'])),
              probStock: cellNum(getByAlias(arr, hMap, ['問題存貨成本']), 2) ?? 0,
              annSales: cellNum(getByAlias(arr, hMap, ['年化 Net Sales (12M)']), 2) ?? 0,
              salesShare: cellNum(getByAlias(arr, hMap, ['銷售佔比 %']), 4),
              annGp: cellNum(getByAlias(arr, hMap, ['年化 GP$ (12M)']), 2) ?? 0,
              gpPct: cellNum(getByAlias(arr, hMap, ['毛利率 GP%']), 4),
              stockCost: cellNum(getByAlias(arr, hMap, ['全線存貨成本']), 2) ?? 0,
              gmroi: cellNum(getByAlias(arr, hMap, ['全線 GMROI (含倉庫)']), 2),
              poQty: cellInt(getByAlias(arr, hMap, ['在途採購單件數'])),
              alertSku: cellInt(getByAlias(arr, hMap, ['警示 SKU 數'])),
              advice: cellText(getByAlias(arr, hMap, ['品牌／供應商建議'])),
            });
          }
        }
      }
      continue;
    }

    if (name === 'SKU 保留建議明細') {
      let hMap: Map<string, number> | null = null;
      for await (const arr of rowIter) {
        if (isRowEmpty(arr)) continue;
        if (!hMap) {
          if (cellText(arr[0]) === 'SKU') {
            hMap = buildHeaderMap(arr);
          }
          continue;
        }
        const sku = cellText(getByAlias(arr, hMap, ['SKU']));
        if (!sku) continue;
        const buyer = cellText(getByAlias(arr, hMap, ['Buyer']));
        if (isExcludedS27Buyer(buyer)) continue;
        const isPlText = cellText(getByAlias(arr, hMap, ['是否 Private Label']));
        skus.push({
          sku,
          brand: cellText(getByAlias(arr, hMap, ['Brand'])),
          desc_text: cellText(getByAlias(arr, hMap, ['SKU Desc'])),
          buyer,
          is_pl: isPlText === '是' || isPlText.toLowerCase() === 'yes' || isPlText.toLowerCase() === 'true',
          mch1: cellText(getByAlias(arr, hMap, ['MCH1'])),
          mch2: cellText(getByAlias(arr, hMap, ['MCH2'])),
          tier: cellText(getByAlias(arr, hMap, ['保留分級'])),
          quadrant: cellText(getByAlias(arr, hMap, ['管理處置象限'])),
          prob_level: cellText(getByAlias(arr, hMap, ['問題等級'])),
          score: cellNum(getByAlias(arr, hMap, ['問題分數']), 1),
          main_prob: cellText(getByAlias(arr, hMap, ['主要問題'])),
          alert_tag: cellText(getByAlias(arr, hMap, ['行動警示標籤'])),
          sales_12m: cellNum(getByAlias(arr, hMap, ['12M Net Sales']), 2),
          gp_12m: cellNum(getByAlias(arr, hMap, ['12M GP$']), 2),
          gp_pct: cellNum(getByAlias(arr, hMap, ['毛利率 GP%']), 4),
          stock_cost: cellNum(getByAlias(arr, hMap, ['全線存貨成本']), 2),
          gmroi: cellNum(getByAlias(arr, hMap, ['全線 GMROI (含倉庫)']), 2),
          shop_gmroi: cellNum(getByAlias(arr, hMap, ['店舖 GMROI (對照)']), 2),
          po_qty: cellInt(getByAlias(arr, hMap, ['在途採購單件數'])),
          blocked_qty: cellInt(getByAlias(arr, hMap, ['倉庫鎖定件數（Blocked＋QI）', '倉庫鎖定件數'])),
          turndays: cellNum(getByAlias(arr, hMap, ['全線周轉日數']), 1),
          extra_json: {
            vendor: cellText(getByAlias(arr, hMap, ['Major Vendor'])),
            sst: cellText(getByAlias(arr, hMap, ['Source Sub Type'])),
            price: cellNum(getByAlias(arr, hMap, ['零售價']), 2),
            band: cellText(getByAlias(arr, hMap, ['價格帶'])),
            status: cellText(getByAlias(arr, hMap, ['Status'])),
            reason: cellText(getByAlias(arr, hMap, ['保留／精簡原因'])),
            advice: cellText(getByAlias(arr, hMap, ['建議行動'])),
            carryShops: cellInt(getByAlias(arr, hMap, ['鋪貨店舖數 (Carry)'])),
            zeroMonths: cellInt(getByAlias(arr, hMap, ['連續零銷月數'])),
            trend3m: cellText(getByAlias(arr, hMap, ['近3個月趨勢狀態'])),
            shopStock: cellNum(getByAlias(arr, hMap, ['店舖存貨成本']), 2),
            whStock: cellNum(getByAlias(arr, hMap, ['倉庫存貨成本']), 2),
            stockQty: cellInt(getByAlias(arr, hMap, ['全線存貨件數'])),
          },
        });
      }
      continue;
    }

    // Drain any unused worksheets (e.g. GMROI 說明與範例, MCH × SST 交叉)
      for await (const _row of rowIter) {
        // no-op
      }
    }
  } catch (err) {
    if (err instanceof S27ParseError) throw err;
    throw new S27ParseError('解析 S27 Excel 失敗，請確認檔案格式正確');
  }

  const requiredSheets = ['保留分級 Summary', 'Cate 理想數量 (MCH1)', 'SKU 保留建議明細'];
  const missing = requiredSheets.filter((s) => !seenSheets.has(s));
  if (missing.length > 0) {
    throw new S27ParseError(`Excel 缺少必要工作表：${missing.join('、')}，請確認是否為 S27 公司級 SKU 組合報表`);
  }
  if (skus.length === 0) {
    throw new S27ParseError('「SKU 保留建議明細」工作表沒有可讀取的 SKU 資料列');
  }

  if (!reportDate && originalFilename) {
    reportDate = inferDateFromFilename(originalFilename);
  }

  // Build Adj. SST summary (6 grouped source types)
  summary.adjSst = buildAdjSstSummary(summary.sstSummary);

  // Enrich Buyer rows with 12M Sales, GP$, GP%, Stock Cost, and Shop GMROI from SKU details
  const buyerAgg = new Map<string, { sales: number; gp: number; stock: number; shopStock: number }>();
  for (const s of skus) {
    if (!s.buyer) continue;
    const g = buyerAgg.get(s.buyer) ?? { sales: 0, gp: 0, stock: 0, shopStock: 0 };
    g.sales += s.sales_12m ?? 0;
    g.gp += s.gp_12m ?? 0;
    g.stock += s.stock_cost ?? 0;
    g.shopStock += Number(s.extra_json.shopStock ?? 0);
    buyerAgg.set(s.buyer, g);
  }
  for (const b of summary.buyers ?? []) {
    const g = buyerAgg.get(b.buyer);
    if (g) {
      b.sales12m = Math.round(g.sales * 100) / 100;
      b.gp12m = Math.round(g.gp * 100) / 100;
      b.stockCost = Math.round(g.stock * 100) / 100;
      b.gpPct = g.sales > 0 ? Math.round((g.gp / g.sales) * 10000) / 10000 : null;
      b.shopGmroi = g.shopStock > 0 ? Math.round((g.gp / g.shopStock) * 100) / 100 : null;
      if (b.gmroi === null && g.stock > 0) {
        b.gmroi = Math.round((g.gp / g.stock) * 100) / 100;
      }
    }
  }

  const cateTot = summary.cates.find((c) => c.mch1 === '總計');
  const sickQuad = summary.quadrants.find((q) => q.quadrant.includes('帶病主力'));
  const poAlert = summary.alerts.find((a) => a.type.includes('在途採購單')) ?? summary.alerts[0];

  const kpis = {
    totalSku: cateTot?.totalSku ?? skus.length,
    activeSku: cateTot?.activeSku ?? 0,
    idealMin: cateTot?.idealMin ?? 0,
    idealMax: cateTot?.idealMax ?? 0,
    cutCount: cateTot?.cutCount ?? 0,
    annSales: cateTot?.annSales ?? 0,
    annGp: cateTot?.annGp ?? 0,
    gpPct: cateTot?.gpPct ?? null,
    stockCost: cateTot?.stockCost ?? 0,
    gmroi: cateTot?.gmroi ?? null,
    shopGmroi: cateTot?.shopGmroi ?? null,
    p1Count: cateTot?.p1 ?? 0,
    p2Count: cateTot?.p2 ?? 0,
    probStock: cateTot?.probStock ?? 0,
    sickCoreCount: sickQuad?.sku ?? 0,
    poAlertSku: poAlert?.sku ?? 0,
    poAlertQty: poAlert?.poQty ?? 0,
  };

  return {
    reportDate,
    periodLabel,
    recent3mLabel,
    kpis,
    summary,
    skus,
  };
}
