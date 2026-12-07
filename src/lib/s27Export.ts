import ExcelJS from 'exceljs';
import type { S27SkuRow } from '../services/s27Dashboard.js';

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

export async function buildS27SkuExcelBuffer(
  reportDate: string | null,
  rows: S27SkuRow[],
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'RP Connect - S27 Executive Portal';
  wb.created = new Date();

  const ws = wb.addWorksheet('SKU 保留建議明細', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  ws.columns = HEADERS.map((h, i) => ({
    header: h,
    key: `c${i}`,
    width: COL_WIDTHS[i] ?? 15,
  }));

  const headerRow = ws.getRow(1);
  headerRow.height = 24;
  headerRow.eachCell((cell) => {
    cell.fill = FILLS.header;
    cell.font = FONTS.header;
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  });

  ws.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: HEADERS.length },
  };

  rows.forEach((r, idx) => {
    const excelRow = ws.addRow([
      reportDate ?? '',
      r.sku,
      r.brand,
      r.desc_text,
      r.buyer,
      r.is_pl ? '是' : '否',
      r.mch1,
      r.mch2,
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
      r.main_prob,
      r.alert_tag,
      String(r.extra_json.advice ?? ''),
    ]);

    const isEven = idx % 2 === 1;
    excelRow.eachCell((cell, colNumber) => {
      if (isEven) cell.fill = FILLS.zebra;
      cell.alignment = { vertical: 'middle' };
      // Text format for SKU so leading zeros / long digits are preserved
      if (colNumber === 2) cell.numFmt = '@';
      else if (colNumber === 12) cell.numFmt = '0.0';
      else if (colNumber === 13 || colNumber === 14 || colNumber === 16) cell.numFmt = '#,##0';
      else if (colNumber === 15) cell.numFmt = '0.0%';
      else if (colNumber === 17 || colNumber === 18) cell.numFmt = '0.00';
      else if (colNumber === 19 || colNumber === 20 || colNumber === 21) cell.numFmt = '#,##0';
    });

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
  });

  const arrayBuffer = await wb.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}
