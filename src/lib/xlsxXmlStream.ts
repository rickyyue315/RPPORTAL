import { StringDecoder } from 'node:string_decoder';
import { normalizeText } from './fields.js';
import type { ZipPartialArchive } from './zipPartial.js';

export interface WorkbookSheetEntry {
  path: string;
  name: string;
  num: number;
}

export interface StreamedXmlRow {
  rowNumber: number;
  cells: string[];
  cellsDefined: number;
  isSelfClosing: boolean;
}

export interface StreamWorksheetRowsOptions {
  maxXmlBytes: number;
  maxColumns: number;
  getSharedStrings: () => Promise<string[]>;
  getWantedColumns?: () => ReadonlySet<number> | null;
  onRow: (row: StreamedXmlRow) => boolean | void | Promise<boolean | void>;
}

const CELL_RE = /<(?:[A-Za-z_][\w.-]*:)?c\b((?:"[^"]*"|'[^']*'|[^>"'])*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?c>)/g;
const TEXT_RUN_RE = /<(?:[A-Za-z_][\w.-]*:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?t>/g;
const VALUE_RE = /<(?:[A-Za-z_][\w.-]*:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?v>/;
const ROW_OPEN_RE = /<(?:[A-Za-z_][\w.-]*:)?row(?=\s|>|\/)/g;
const ROW_CLOSE_RE = /<\/(?:[A-Za-z_][\w.-]*:)?row>/;
const SI_RE = /<(?:[A-Za-z_][\w.-]*:)?si\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?si>/g;

export function decodeXmlEntities(s: string): string {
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

function columnIndexFromRef(ref: string): number | null {
  const letters = ref.match(/^([A-Za-z]+)/)?.[1];
  if (!letters) return null;
  let out = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.charCodeAt(i);
    const upper = code >= 97 && code <= 122 ? code - 32 : code;
    out = out * 26 + (upper - 64);
  }
  return out - 1;
}

function normalizeZipPath(target: string): string {
  const cleaned = target.replace(/\\/g, '/').replace(/^\/+/, '');
  if (cleaned.startsWith('xl/')) return cleaned;
  return `xl/${cleaned}`;
}

export async function readWorkbookSheetList(
  archive: ZipPartialArchive,
): Promise<WorkbookSheetEntry[]> {
  const worksheetEntries = archive
    .entryNames()
    .map((name) => {
      const m = name.match(/^xl\/worksheets\/sheet(\d+)\.xml$/i);
      return m ? { path: name, num: Number(m[1]) } : null;
    })
    .filter((x): x is { path: string; num: number } => Boolean(x))
    .sort((a, b) => a.num - b.num);

  if (worksheetEntries.length === 0) return [];

  const wbXml = await archive.readEntryUtf8('xl/workbook.xml', 2 * 1024 * 1024).catch(() => null);
  const relsXml = await archive.readEntryUtf8('xl/_rels/workbook.xml.rels', 2 * 1024 * 1024).catch(() => null);

  if (!wbXml) {
    return worksheetEntries.map((e) => ({ path: e.path, name: `Sheet${e.num}`, num: e.num }));
  }

  const rIdToPath = new Map<string, string>();
  if (relsXml) {
    for (const m of relsXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?Relationship\b[^>]*>/g)) {
      const tag = m[0];
      const idM = tag.match(/\bId="([^"]+)"/);
      const tgtM = tag.match(/\bTarget="([^"]+)"/);
      if (!idM || !tgtM) continue;
      const target = normalizeZipPath(tgtM[1]!);
      if (archive.hasEntry(target)) {
        rIdToPath.set(idM[1]!, target);
      }
    }
  }

  const sheetTags = [...wbXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?sheet\b[^>]*>/g)];
  if (sheetTags.length === 0) {
    return worksheetEntries.map((e) => ({ path: e.path, name: `Sheet${e.num}`, num: e.num }));
  }

  const result: WorkbookSheetEntry[] = [];
  const usedPaths = new Set<string>();
  const pathByLower = new Map(worksheetEntries.map((e) => [e.path.toLowerCase(), e]));

  for (let i = 0; i < sheetTags.length; i += 1) {
    const tag = sheetTags[i]![0];
    const nameM = tag.match(/\bname="([^"]*)"/);
    const rIdM = tag.match(/\br:id="([^"]+)"/);
    const name = nameM ? decodeXmlEntities(nameM[1]!).trim() : `Sheet${i + 1}`;
    const resolvedPath = rIdM ? rIdToPath.get(rIdM[1]!) : undefined;

    if (resolvedPath) {
      const matched = pathByLower.get(resolvedPath.toLowerCase());
      if (matched && !usedPaths.has(matched.path)) {
        usedPaths.add(matched.path);
        result.push({ path: matched.path, name, num: matched.num });
        continue;
      }
    }
    const fallback = worksheetEntries[i];
    if (fallback && !usedPaths.has(fallback.path)) {
      usedPaths.add(fallback.path);
      result.push({ path: fallback.path, name, num: fallback.num });
    }
  }

  for (const e of worksheetEntries) {
    if (!usedPaths.has(e.path)) {
      result.push({ path: e.path, name: `Sheet${e.num}`, num: e.num });
    }
  }

  return result;
}

export async function loadSharedStrings(
  archive: ZipPartialArchive,
  maxBytes: number,
): Promise<string[]> {
  if (!archive.hasEntry('xl/sharedStrings.xml')) return [];
  const xml = await archive.readEntryUtf8('xl/sharedStrings.xml', maxBytes);
  if (!xml) return [];
  const out: string[] = [];
  SI_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SI_RE.exec(xml)) !== null) {
    const inner = m[1]!;
    if (!inner.includes('<')) {
      out.push('');
      continue;
    }
    let text = '';
    TEXT_RUN_RE.lastIndex = 0;
    let tm: RegExpExecArray | null;
    while ((tm = TEXT_RUN_RE.exec(inner)) !== null) {
      text += tm[1]!;
    }
    out.push(decodeXmlEntities(text));
  }
  return out;
}

async function parseRowCells(
  innerXml: string,
  maxColumns: number,
  getSharedStrings: () => Promise<string[]>,
  wantedCols: ReadonlySet<number> | null,
): Promise<{ cells: string[]; cellsDefined: number }> {
  const cells: string[] = [];
  let cellsDefined = 0;
  let seq = 0;
  let shared: string[] | null = null;

  CELL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CELL_RE.exec(innerXml)) !== null) {
    cellsDefined += 1;
    const attrs = m[1] ?? '';
    const inner = m[2] ?? '';
    const refM = attrs.match(/\br="([A-Za-z]+)\d*"/);
    const refCol = refM ? columnIndexFromRef(refM[1]!) : null;
    const col = refCol === null ? seq : refCol;
    seq = col + 1;
    if (col < 0 || col >= maxColumns) continue;
    if (wantedCols && !wantedCols.has(col)) continue;

    if (!inner) {
      cells[col] = '';
      continue;
    }

    const type = attrs.match(/\bt="([^"]*)"/)?.[1] ?? '';
    let text = '';
    if (type === 'inlineStr') {
      TEXT_RUN_RE.lastIndex = 0;
      let tm: RegExpExecArray | null;
      while ((tm = TEXT_RUN_RE.exec(inner)) !== null) {
        text += tm[1]!;
      }
      text = decodeXmlEntities(text);
    } else if (type === 's') {
      const rawIdx = VALUE_RE.exec(inner)?.[1] ?? '';
      const idx = Number(rawIdx);
      if (shared === null) shared = await getSharedStrings();
      text = (Number.isFinite(idx) ? shared[idx] : '') ?? '';
    } else if (type === 'b') {
      const v = VALUE_RE.exec(inner)?.[1] ?? '';
      text = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : '';
    } else if (type === 'e') {
      text = '';
    } else {
      text = decodeXmlEntities(VALUE_RE.exec(inner)?.[1] ?? '');
    }

    cells[col] = normalizeText(text);
  }

  return { cells, cellsDefined };
}

function findTagClose(s: string, start: number): number {
  let quote = 0;
  for (let i = start; i < s.length; i += 1) {
    const ch = s.charCodeAt(i);
    if (quote !== 0) {
      if (ch === quote) quote = 0;
    } else if (ch === 34 || ch === 39) {
      quote = ch;
    } else if (ch === 62) {
      return i;
    }
  }
  return -1;
}

export async function streamWorksheetRows(
  archive: ZipPartialArchive,
  sheetPath: string,
  opts: StreamWorksheetRowsOptions,
): Promise<boolean> {
  const stream = await archive.openEntryStream(sheetPath);
  if (!stream) return false;

  const decoder = new StringDecoder('utf8');
  let carry = '';
  let totalBytes = 0;
  let rowNo = 0;
  let stopped = false;

  const processCarry = async (isEof: boolean): Promise<void> => {
    let cursor = 0;
    while (!stopped) {
      ROW_OPEN_RE.lastIndex = cursor;
      const openMatch = ROW_OPEN_RE.exec(carry);
      if (!openMatch) {
        if (isEof) {
          carry = '';
        } else {
          // Retain only enough tail in case `<x:row` is split across chunk boundary
          const keep = Math.min(carry.length - cursor, 64);
          carry = carry.slice(carry.length - keep);
        }
        return;
      }

      const openStart = openMatch.index;
      const openEnd = findTagClose(carry, openStart);
      if (openEnd === -1) {
        if (isEof) {
          carry = '';
          return;
        }
        carry = carry.slice(openStart);
        return;
      }

      const openTag = carry.slice(openStart, openEnd + 1);
      const attrs = openTag.slice(openMatch[0].length, openTag.endsWith('/>') ? -2 : -1);
      const explicitRow = /\br="(\d+)"/.exec(attrs);
      rowNo = explicitRow ? Number(explicitRow[1]) : rowNo + 1;

      if (openTag.endsWith('/>')) {
        cursor = openEnd + 1;
        const cont = await opts.onRow({
          rowNumber: rowNo,
          cells: [],
          cellsDefined: 0,
          isSelfClosing: true,
        });
        if (cont === false) {
          stopped = true;
          return;
        }
        continue;
      }

      const contentStart = openEnd + 1;
      const closeRel = carry.slice(contentStart).match(ROW_CLOSE_RE);
      if (!closeRel || closeRel.index === undefined) {
        if (isEof) {
          carry = '';
          return;
        }
        carry = carry.slice(openStart);
        return;
      }

      const innerXml = carry.slice(contentStart, contentStart + closeRel.index);
      cursor = contentStart + closeRel.index + closeRel[0].length;

      const wanted = opts.getWantedColumns?.() ?? null;
      const { cells, cellsDefined } = await parseRowCells(
        innerXml,
        opts.maxColumns,
        opts.getSharedStrings,
        wanted,
      );
      const cont = await opts.onRow({
        rowNumber: rowNo,
        cells,
        cellsDefined,
        isSelfClosing: false,
      });
      if (cont === false) {
        stopped = true;
        return;
      }
    }
  };

  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > opts.maxXmlBytes) {
        throw new Error('XML_TOO_LARGE');
      }
      carry += decoder.write(buf);
      await processCarry(false);
      if (stopped) {
        stream.destroy();
        break;
      }
    }
    if (!stopped) {
      carry += decoder.end();
      await processCarry(true);
    }
  } finally {
    if (!stream.destroyed) stream.destroy();
  }

  return true;
}
