import { PassThrough, type Writable } from 'node:stream';
import ExcelJS from 'exceljs';
import { toHKString } from './time.js';
import type { S27SkuRow } from '../services/s27Dashboard.js';
import { sanitizeExcelCell } from './excelSanitize.js';

/** 匯出追溯資料：誰、何時、從哪個 IP 匯出。用於頁首水印及檔案屬性。 */
export interface S27ExportTrace {
  actor: string;
  displayName?: string;
  role: 'exec' | 'admin';
  ip?: string;
  exportedAt?: Date;
}

const HEADERS = [
  '報表日期', 'SKU', 'Brand', 'SKU Desc', 'Buyer', 'Private Label',
  'MCH1', 'MCH2', '保留分級', '問題等級', '管理處置象限', '問題分數',
  '12M Net Sales', '12M GP$', '毛利率 GP%', '全線存貨成本',
  '全線 GMROI', '店舖 GMROI', '周轉日數', '在途採購單件數', '倉庫鎖定件數',
  '主要問題', '行動警示', '建議行動',
];

const COL_WIDTHS = [
  12, 16, 22, 34, 18, 12,
  18, 22, 18, 12, 26, 10,
  15, 14, 12, 15,
  12, 12, 11, 15, 15,
  24, 24, 30,
];

const COL_NUM_FMTS: Record<number, string> = {
  2: '@',
  12: '0.0',
  13: '#,##0',
  14: '#,##0',
  15: '0.0%',
  16: '#,##0',
  17: '0.00',
  18: '0.00',
  19: '#,##0',
  20: '#,##0',
  21: '#,##0',
};

const FILLS = {
  header: { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FF072C4D' } },
  zebra: { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFF8FAFC' } },
  danger: { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFFDECEA' } },
  warning: { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFFEF9E7' } },
  brand: { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFEAF2FB' } },
  success: { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFEAFAF1' } },
};

const FONTS = {
  header: { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 },
  danger: { bold: true, color: { argb: 'FFB42318' } },
  warning: { bold: true, color: { argb: 'FF92600A' } },
  brand: { bold: true, color: { argb: 'FF0F5C9C' } },
  success: { bold: true, color: { argb: 'FF1E8449' } },
};

const HEADER_ALIGNMENT: Partial<ExcelJS.Alignment> = {
  vertical: 'middle',
  horizontal: 'center',
  wrapText: true,
};

const MIDDLE_ALIGNMENT: Partial<ExcelJS.Alignment> = {
  vertical: 'middle',
};

/* ==================== 頁首水印 ==================== */
// 水印佔最頂兩行（1 = 匯出人／時間／IP，2 = 禁止外傳警示），表頭固定在第 3 行。
// 三行一併凍結，令任何人拉動表格時水印仍然貼在頂部——截圖、轉發都會連住匯出人。
const HEADER_ROW = 3;

const WATERMARK_FILLS = {
  trace: { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFB42318' } },
  warn: { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFFEF3CD' } },
};

const WATERMARK_FONTS = {
  trace: { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 },
  warn: { bold: true, color: { argb: 'FF92600A' }, size: 9 },
};

function actorLabelOf(trace: S27ExportTrace | undefined): string {
  if (!trace) return '未記錄';
  const name = trace.displayName?.trim();
  if (!name) return trace.actor;
  // Admin 預覽的 displayName 本身已含帳號（如「admin（Admin 預覽）」），避免重複括號。
  return name.includes(trace.actor) ? name : `${name}（${trace.actor}）`;
}

function buildTraceLines(
  trace: S27ExportTrace | undefined,
  reportDate: string | null,
  stamp: string,
): { traceLine: string; warnLine: string } {
  const roleLabel = trace ? (trace.role === 'admin' ? 'Admin' : '管理層') : '未記錄';
  const ipLabel = trace?.ip || '未記錄';

  const traceLine = [
    '機密｜僅限內部使用，禁止轉發',
    `匯出人：${actorLabelOf(trace)}`,
    `角色：${roleLabel}`,
    `匯出時間：${stamp} HKT`,
    `IP：${ipLabel}`,
    reportDate ? `報表日期：${reportDate}` : '',
  ]
    .filter(Boolean)
    .join('　·　');

  const warnLine =
    '本檔含成本、毛利及 GMROI 機密數據。匯出人、時間及 IP 已寫入稽核日誌，外流可追溯至匯出帳戶。';

  return { traceLine, warnLine };
}

function writeWatermarkRows(
  ws: ExcelJS.Worksheet,
  trace: S27ExportTrace | undefined,
  reportDate: string | null,
  stamp: string,
): void {
  const { traceLine, warnLine } = buildTraceLines(trace, reportDate, stamp);

  ws.mergeCells(1, 1, 1, HEADERS.length);
  const traceRow = ws.getRow(1);
  traceRow.height = 22;
  const traceCell = traceRow.getCell(1);
  traceCell.value = traceLine;
  traceCell.fill = WATERMARK_FILLS.trace;
  traceCell.font = WATERMARK_FONTS.trace;
  traceCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  traceRow.commit();

  ws.mergeCells(2, 1, 2, HEADERS.length);
  const warnRow = ws.getRow(2);
  warnRow.height = 18;
  const warnCell = warnRow.getCell(1);
  warnCell.value = warnLine;
  warnCell.fill = WATERMARK_FILLS.warn;
  warnCell.font = WATERMARK_FONTS.warn;
  warnCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  warnRow.commit();

  // 列印／轉 PDF 時，頁首頁尾一樣帶匯出人，杜絕「只印一頁就無水印」。
  const actorLabel = actorLabelOf(trace);
  ws.headerFooter = {
    oddHeader: `&L&"Microsoft JhengHei,Bold"&9RP Connect｜S27 機密 — 禁止轉發&R&9匯出人：${actorLabel}　${stamp} HKT`,
    oddFooter: `&L&9只限內部使用&C&9第 &P / &N 頁&R&9IP：${trace?.ip || '未記錄'}`,
  };
  ws.pageSetup = {
    orientation: 'landscape',
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    printTitlesRow: `${HEADER_ROW}:${HEADER_ROW}`,
  };
}

/**
 * Streams the S27 SKU Excel workbook directly to a writable stream using
 * ExcelJS WorkbookWriter so exporting 10,000 rows does not hold the full DOM
 * and zip buffer in memory at once.
 */
export async function writeS27SkuExcelToStream(
  stream: Writable,
  reportDate: string | null,
  rows: S27SkuRow[],
  trace?: S27ExportTrace,
): Promise<void> {
  const exportedAt = trace?.exportedAt ?? new Date();
  const stamp = toHKString(exportedAt);
  const actorLabel = actorLabelOf(trace);

  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream,
    useStyles: true,
    useSharedStrings: false,
  });
  wb.creator = 'RP Connect - S27 Executive Portal';
  wb.lastModifiedBy = actorLabel;
  wb.created = exportedAt;
  wb.modified = exportedAt;
  wb.title = reportDate ? `S27 SKU 保留建議明細 ${reportDate}` : 'S27 SKU 保留建議明細';
  wb.subject = '機密 — 只限管理層內部使用，禁止轉發';
  wb.description = `匯出人：${actorLabel}；匯出時間：${stamp} HKT；IP：${trace?.ip || '未記錄'}`;
  wb.keywords = `S27;機密;匯出人:${actorLabel};匯出時間:${stamp}`;
  wb.category = '機密';
  wb.company = 'RP Connect';

  const ws = wb.addWorksheet('SKU 保留建議明細', {
    views: [{ state: 'frozen', ySplit: HEADER_ROW }],
  });

  // Shared column-level alignment & numFmt avoid allocating 240k style objects
  ws.columns = HEADERS.map((_h, i) => {
    const colNumber = i + 1;
    const numFmt = COL_NUM_FMTS[colNumber];
    const style: Partial<ExcelJS.Style> = numFmt
      ? { alignment: MIDDLE_ALIGNMENT, numFmt }
      : { alignment: MIDDLE_ALIGNMENT };
    return {
      key: `c${i}`,
      width: COL_WIDTHS[i] ?? 15,
      style,
    };
  });

  writeWatermarkRows(ws, trace, reportDate, stamp);

  const headerRow = ws.getRow(HEADER_ROW);
  headerRow.height = 24;
  HEADERS.forEach((label, i) => {
    const cell = headerRow.getCell(i + 1);
    cell.value = label;
    cell.fill = FILLS.header;
    cell.font = FONTS.header;
    cell.alignment = HEADER_ALIGNMENT;
  });
  headerRow.commit();

  ws.autoFilter = {
    from: { row: HEADER_ROW, column: 1 },
    to: { row: HEADER_ROW, column: HEADERS.length },
  };

  for (let idx = 0; idx < rows.length; idx += 1) {
    const r = rows[idx]!;
    const excelRow = ws.addRow([
      reportDate ?? '',
      r.sku,
      sanitizeExcelCell(r.brand),
      sanitizeExcelCell(r.desc_text),
      sanitizeExcelCell(r.buyer),
      r.is_pl ? '是' : '否',
      sanitizeExcelCell(r.mch1),
      sanitizeExcelCell(r.mch2),
      r.tier,
      r.prob_level,
      r.quadrant,
      r.score,
      r.sales_12m,
      r.gp_12m,
      r.gp_pct,
      r.stock_cost,
      r.gmroi,
      r.shop_gmroi,
      r.turndays,
      r.po_qty,
      r.blocked_qty,
      sanitizeExcelCell(r.main_prob),
      sanitizeExcelCell(r.alert_tag),
      sanitizeExcelCell(String(r.extra_json.advice ?? '')),
    ]);

    if (idx % 2 === 1) {
      for (let colNumber = 1; colNumber <= HEADERS.length; colNumber += 1) {
        excelRow.getCell(colNumber).fill = FILLS.zebra;
      }
    }

    // Color-code 問題等級 (col 10)
    const probCell = excelRow.getCell(10);
    if (r.prob_level === 'P1 嚴重') {
      probCell.fill = FILLS.danger;
      probCell.font = FONTS.danger;
    } else if (r.prob_level === 'P2 優先') {
      probCell.fill = FILLS.warning;
      probCell.font = FONTS.warning;
    } else if (r.prob_level === 'P3 監察') {
      probCell.fill = FILLS.brand;
      probCell.font = FONTS.brand;
    } else if (r.prob_level === '正常') {
      probCell.fill = FILLS.success;
      probCell.font = FONTS.success;
    }

    // Color-code 負毛利 (col 15)
    if (r.gp_pct !== null && r.gp_pct < 0) {
      const gpCell = excelRow.getCell(15);
      gpCell.fill = FILLS.danger;
      gpCell.font = FONTS.danger;
    }

    // Color-code 全線 GMROI (col 17)
    if (r.gmroi !== null) {
      const gmCell = excelRow.getCell(17);
      if (r.gmroi >= 2.5) {
        gmCell.fill = FILLS.success;
        gmCell.font = FONTS.success;
      } else if (r.gmroi >= 1.5) {
        gmCell.fill = FILLS.brand;
        gmCell.font = FONTS.brand;
      } else if (r.gmroi >= 1.0) {
        gmCell.fill = FILLS.warning;
        gmCell.font = FONTS.warning;
      } else {
        gmCell.fill = FILLS.danger;
        gmCell.font = FONTS.danger;
      }
    }

    // Color-code 在途採購單件數 (col 20) when risky (長尾 / 非活躍)
    if (r.po_qty > 0 && (r.tier.includes('長尾') || r.tier.includes('非活躍'))) {
      const poCell = excelRow.getCell(20);
      poCell.fill = FILLS.danger;
      poCell.font = FONTS.danger;
    }

    excelRow.commit();
  }

  await ws.commit();
  await wb.commit();
}

export async function buildS27SkuExcelBuffer(
  reportDate: string | null,
  rows: S27SkuRow[],
  trace?: S27ExportTrace,
): Promise<Buffer> {
  const pass = new PassThrough();
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    pass.on('data', (chunk: Buffer) => chunks.push(chunk));
    pass.on('end', () => resolve(Buffer.concat(chunks)));
    pass.on('error', reject);
  });
  try {
    await writeS27SkuExcelToStream(pass, reportDate, rows, trace);
    return await done;
  } catch (err) {
    pass.destroy(err instanceof Error ? err : new Error(String(err)));
    throw err;
  }
}
