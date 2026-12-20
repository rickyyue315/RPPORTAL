import ExcelJS from 'exceljs';
import {
  SAP_COLUMNS,
  TEMPLATE_COLUMNS,
  RP_TEAM_SHEET,
  RP_TYPE_OPTIONS,
  ND_CODE_OPTIONS,
  URGENT_COLUMNS,
  URGENT_SHEET,
  URGENT_QTY_MIN,
  URGENT_QTY_MAX,
  URGENT_REASONS,
  urgentReasonLabel,
  SALES_COLUMNS,
  SALES_SHEET,
  SALES_EXPORT_COLUMNS,
  RETURN_COLUMNS,
  RETURN_SHEET,
  RETURN_QTY_MIN,
  RETURN_QTY_MAX,
  RETURN_REASONS,
  RETURN_EXPORT_COLUMNS,
  returnReasonLabel,
} from '../lib/fields.js';
import { toHKDateString, toHKString } from '../lib/time.js';
import type { SubmissionRow } from '../services/submissions.js';

function sanitizeExcelCell(v: unknown): string {
  const s = String(v ?? '');
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

type ValidationSheet = ExcelJS.Worksheet & {
  dataValidations: {
    add(address: string, validation: ExcelJS.DataValidation): void;
  };
};

function asValidationSheet(sheet: ExcelJS.Worksheet): ValidationSheet {
  return sheet as ValidationSheet;
}

/** Generates the template workbook for download (headers + data validation dropdowns). */
export async function generateTemplateWorkbook(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(RP_TEAM_SHEET);

  // Hidden list sheet, mirroring the original template's " Data Validation" sheet.
  const listSheet = workbook.addWorksheet(' Data Validation', { state: 'hidden' });
  const listLabels = ['All Shops', 'All Shops (exclude HB87)', 'HK Shops', 'MO Shops', 'Shop Class A', 'Shop Class B', 'Shop Class C', 'Shop Class D'];
  listLabels.forEach((label, i) => {
    listSheet.getCell(i + 1, 1).value = label;
  });
  ND_CODE_OPTIONS.forEach((code, i) => {
    listSheet.getCell(i + 1, 2).value = code;
  });

  const headerStyle: Partial<ExcelJS.Style> = {
    font: { bold: true, color: { argb: 'FF000000' } },
    fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } },
    border: {
      top: { style: 'thin' },
      left: { style: 'thin' },
      bottom: { style: 'thin' },
      right: { style: 'thin' },
    },
  };

  TEMPLATE_COLUMNS.forEach((name, i) => {
    const cell = sheet.getCell(1, i + 1);
    cell.value = name;
    cell.style = headerStyle;
  });

  // Data validation dropdowns replicating the original template.
  const lastDataRow = 2001;
  const colLetter = (templateColumn: string) => String.fromCharCode(64 + TEMPLATE_COLUMNS.indexOf(templateColumn as (typeof TEMPLATE_COLUMNS)[number]) + 1);
  const range = (templateColumn: string) => `${colLetter(templateColumn)}2:${colLetter(templateColumn)}${lastDataRow}`;

  const vSheet = asValidationSheet(sheet);
  vSheet.dataValidations.add(range('RP Type'), {
    type: 'list',
    allowBlank: true,
    formulae: [`"${RP_TYPE_OPTIONS.join(',')}"`],
  });
  vSheet.dataValidations.add(range('ND Code'), {
    type: 'list',
    allowBlank: true,
    formulae: [`' Data Validation'!$B$1:$B$${ND_CODE_OPTIONS.length}`],
  });

  const widths = [14, 18, 10, 14, 45, 30];
  widths.forEach((w, i) => {
    sheet.getColumn(i + 1).width = w;
  });
  sheet.getColumn(1).numFmt = '@';
  sheet.getColumn(2).numFmt = '@';

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

export interface ExportFilters {
  fromDate?: string;
  toDate?: string;
  siteCode?: string;
  includeExported?: boolean;
}

export function buildSapExportBuffer(rows: SubmissionRow[]): Promise<Buffer> {
  return (async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(RP_TEAM_SHEET);
    sheet.addRow([...SAP_COLUMNS]);

    const headerStyle: Partial<ExcelJS.Style> = {
      font: { bold: true },
      fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } },
    };
    for (let c = 1; c <= SAP_COLUMNS.length; c++) {
      const cell = sheet.getCell(1, c);
      cell.style = headerStyle;
    }

    for (const row of rows) {
      sheet.addRow([
        toHKDateString(row.application_date),
        row.requested_by_email,
        row.site_code,
        sanitizeExcelCell(row.brand),
        row.sku,
        row.rp_type,
        row.safety_stock,
        row.nd_code,
        sanitizeExcelCell(row.remark),
      ]);
    }

    const widths = [18, 22, 14, 16, 18, 10, 14, 45, 30];
    widths.forEach((w, i) => {
      sheet.getColumn(i + 1).width = w;
    });

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  })();
}

/** Generates the Urgent Order import template (Site Code | SKU | QTY | Urgent Reason | Other Reason). */
export async function generateUrgentTemplateWorkbook(maxQty: number = URGENT_QTY_MAX): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(URGENT_SHEET);

  const headerStyle: Partial<ExcelJS.Style> = {
    font: { bold: true, color: { argb: 'FF000000' } },
    fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } },
    border: {
      top: { style: 'thin' },
      left: { style: 'thin' },
      bottom: { style: 'thin' },
      right: { style: 'thin' },
    },
  };

  URGENT_COLUMNS.forEach((name, i) => {
    const cell = sheet.getCell(1, i + 1);
    cell.value = name;
    cell.style = headerStyle;
  });

  const vSheet = asValidationSheet(sheet);
  vSheet.dataValidations.add('C2:C2001', {
    type: 'whole',
    operator: 'between',
    allowBlank: true,
    formulae: [URGENT_QTY_MIN, maxQty],
  });
  vSheet.dataValidations.add('D2:D2001', {
    type: 'list',
    allowBlank: true,
    formulae: [`"${URGENT_REASONS.map((r) => r.label).join(',')}"`],
  });

  sheet.getColumn(1).width = 14;
  sheet.getColumn(2).width = 22;
  sheet.getColumn(1).numFmt = '@';
  sheet.getColumn(2).numFmt = '@';
  sheet.getColumn(3).width = 12;
  sheet.getColumn(4).width = 45;
  sheet.getColumn(5).width = 30;

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

export interface UrgentExportRow {
  application_no: string;
  site_code: string;
  sku: string;
  qty: number | null;
  urgent_reason: string | null;
  urgent_reason_other: string | null;
}

/** Builds the Urgent Order export workbook (Application No. | Site Code | SKU | QTY | Urgent Reason | Other Reason). */
export function buildUrgentExportBuffer(rows: UrgentExportRow[]): Promise<Buffer> {
  return (async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(URGENT_SHEET);
    sheet.addRow(['Application No.', ...URGENT_COLUMNS]);

    const headerStyle: Partial<ExcelJS.Style> = {
      font: { bold: true },
      fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } },
    };
    for (let c = 1; c <= URGENT_COLUMNS.length + 1; c++) {
      const cell = sheet.getCell(1, c);
      cell.style = headerStyle;
    }

    for (const row of rows) {
      sheet.addRow([
        row.application_no,
        row.site_code,
        row.sku,
        row.qty,
        urgentReasonLabel(row.urgent_reason),
        sanitizeExcelCell(row.urgent_reason_other ?? ''),
      ]);
    }

    sheet.getColumn(1).width = 32;
    sheet.getColumn(2).width = 14;
    sheet.getColumn(3).width = 22;
    sheet.getColumn(4).width = 12;
    sheet.getColumn(5).width = 45;
    sheet.getColumn(6).width = 30;

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  })();
}

export interface ImportRecordRow {
  row: number;
  application_no: string;
  site_code: string;
  sku: string;
  rp_type?: string;
  safety_stock?: string;
  nd_code?: string;
  remark?: string;
  submitted_at: string;
}

/** Builds the import record workbook: one sheet per Site Code with that store's imported rows. */
export async function buildImportRecordBuffer(rows: ImportRecordRow[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const headerStyle: Partial<ExcelJS.Style> = {
    font: { bold: true },
    fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } },
  };
  const headers = ['Excel 行', '申請編號', 'Site Code', 'SKU', 'RP Type', 'Safety stock', 'ND Code', 'Remark', '已收件時間'];
  const widths = [10, 32, 12, 20, 10, 14, 45, 30, 24];

  const bySite = new Map<string, ImportRecordRow[]>();
  for (const r of rows) {
    const list = bySite.get(r.site_code) ?? [];
    list.push(r);
    bySite.set(r.site_code, list);
  }

  for (const site of [...bySite.keys()].sort()) {
    const sheet = workbook.addWorksheet(site.slice(0, 31));
    sheet.addRow(headers);
    for (let c = 1; c <= headers.length; c++) {
      sheet.getCell(1, c).style = headerStyle;
    }
    for (const r of bySite.get(site)!) {
      sheet.addRow([
        r.row,
        r.application_no,
        r.site_code,
        r.sku,
        r.rp_type ?? '',
        r.safety_stock ?? '',
        r.nd_code ?? '',
        sanitizeExcelCell(r.remark ?? ''),
        r.submitted_at,
      ]);
    }
    widths.forEach((w, i) => {
      sheet.getColumn(i + 1).width = w;
    });
  }

  if (workbook.worksheets.length === 0) {
    const sheet = workbook.addWorksheet('Import Record');
    sheet.addRow(headers);
    for (let c = 1; c <= headers.length; c++) {
      sheet.getCell(1, c).style = headerStyle;
    }
    widths.forEach((w, i) => {
      sheet.getColumn(i + 1).width = w;
    });
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

export interface UrgentImportRecordRow {
  row: number;
  application_no: string;
  site_code: string;
  sku: string;
  qty: number;
  urgent_reason?: string;
  urgent_reason_other?: string;
  submitted_at: string;
}

/** Builds the Urgent import record workbook: one sheet per Site Code with that store's imported rows. */
export async function buildUrgentImportRecordBuffer(rows: UrgentImportRecordRow[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const headerStyle: Partial<ExcelJS.Style> = {
    font: { bold: true },
    fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } },
  };
  const headers = ['Excel 行', '申請編號', 'Site Code', 'SKU', 'QTY', 'Urgent Reason', 'Other Reason', '已收件時間'];
  const widths = [10, 32, 12, 20, 10, 45, 30, 24];

  const bySite = new Map<string, UrgentImportRecordRow[]>();
  for (const r of rows) {
    const list = bySite.get(r.site_code) ?? [];
    list.push(r);
    bySite.set(r.site_code, list);
  }

  for (const site of [...bySite.keys()].sort()) {
    const sheet = workbook.addWorksheet(site.slice(0, 31));
    sheet.addRow(headers);
    for (let c = 1; c <= headers.length; c++) {
      sheet.getCell(1, c).style = headerStyle;
    }
    for (const r of bySite.get(site)!) {
      sheet.addRow([
        r.row,
        r.application_no,
        r.site_code,
        r.sku,
        r.qty,
        urgentReasonLabel(r.urgent_reason),
        sanitizeExcelCell(r.urgent_reason_other ?? ''),
        r.submitted_at,
      ]);
    }
    widths.forEach((w, i) => {
      sheet.getColumn(i + 1).width = w;
    });
  }

  if (workbook.worksheets.length === 0) {
    const sheet = workbook.addWorksheet('Import Record');
    sheet.addRow(headers);
    for (let c = 1; c <= headers.length; c++) {
      sheet.getCell(1, c).style = headerStyle;
    }
    widths.forEach((w, i) => {
      sheet.getColumn(i + 1).width = w;
    });
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

/** Generates the dedicated two-column sudden sales import template. */
export async function generateSalesTemplateWorkbook(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(SALES_SHEET);
  const headerStyle: Partial<ExcelJS.Style> = {
    font: { bold: true, color: { argb: 'FF000000' } },
    fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } },
    border: {
      top: { style: 'thin' },
      left: { style: 'thin' },
      bottom: { style: 'thin' },
      right: { style: 'thin' },
    },
  };
  SALES_COLUMNS.forEach((name, index) => {
    const cell = sheet.getCell(1, index + 1);
    cell.value = name;
    cell.style = headerStyle;
  });
  sheet.getColumn(1).width = 16;
  sheet.getColumn(2).width = 24;
  sheet.getColumn(1).numFmt = '@';
  sheet.getColumn(2).numFmt = '@';
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export interface SalesImportRecordRow {
  row: number;
  application_no: string;
  site_code: string;
  sku: string;
  submitted_at: string;
}

/** Builds the sudden sales import record workbook, one sheet per Site Code. */
export async function buildSalesImportRecordBuffer(rows: SalesImportRecordRow[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const headerStyle: Partial<ExcelJS.Style> = {
    font: { bold: true },
    fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } },
  };
  const headers = ['Excel 行', '申請編號', 'Site Code', 'SKU', '已收件時間'];
  const bySite = new Map<string, SalesImportRecordRow[]>();
  for (const row of rows) {
    const siteRows = bySite.get(row.site_code) ?? [];
    siteRows.push(row);
    bySite.set(row.site_code, siteRows);
  }
  for (const site of [...bySite.keys()].sort()) {
    const sheet = workbook.addWorksheet(site.slice(0, 31));
    sheet.addRow(headers);
    headers.forEach((_, index) => { sheet.getCell(1, index + 1).style = headerStyle; });
    for (const row of bySite.get(site)!) {
      sheet.addRow([row.row, row.application_no, row.site_code, row.sku, row.submitted_at]);
    }
    [10, 32, 14, 24, 24].forEach((width, index) => { sheet.getColumn(index + 1).width = width; });
  }
  if (workbook.worksheets.length === 0) {
    const sheet = workbook.addWorksheet('Import Record');
    sheet.addRow(headers);
    headers.forEach((_, index) => { sheet.getCell(1, index + 1).style = headerStyle; });
    [10, 32, 14, 24, 24].forEach((width, index) => { sheet.getColumn(index + 1).width = width; });
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export interface SalesExportRow {
  application_date: string;
  requested_by_email: string;
  site_code: string;
  sku: string;
}

/** Builds the four-column sudden sales admin export workbook. */
export function buildSalesExportBuffer(rows: SalesExportRow[]): Promise<Buffer> {
  return (async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(RP_TEAM_SHEET);
    sheet.addRow([...SALES_EXPORT_COLUMNS]);
    const headerStyle: Partial<ExcelJS.Style> = {
      font: { bold: true },
      fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } },
    };
    SALES_EXPORT_COLUMNS.forEach((_, index) => { sheet.getCell(1, index + 1).style = headerStyle; });
    for (const row of rows) {
      sheet.addRow([toHKDateString(row.application_date), row.requested_by_email, row.site_code, row.sku]);
    }
    [18, 22, 14, 24].forEach((width, index) => { sheet.getColumn(index + 1).width = width; });
    return Buffer.from(await workbook.xlsx.writeBuffer());
  })();
}

/** Generates the return-goods import template. */
export async function generateReturnTemplateWorkbook(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(RETURN_SHEET);
  const headerStyle: Partial<ExcelJS.Style> = {
    font: { bold: true, color: { argb: 'FF000000' } },
    fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } },
    border: {
      top: { style: 'thin' },
      left: { style: 'thin' },
      bottom: { style: 'thin' },
      right: { style: 'thin' },
    },
  };
  RETURN_COLUMNS.forEach((name, index) => {
    const cell = sheet.getCell(1, index + 1);
    cell.value = name;
    cell.style = headerStyle;
  });
  const validationSheet = asValidationSheet(sheet);
  validationSheet.dataValidations.add('C2:C2001', {
    type: 'whole',
    operator: 'between',
    allowBlank: true,
    formulae: [RETURN_QTY_MIN, RETURN_QTY_MAX],
  });
  validationSheet.dataValidations.add('D2:D2001', {
    type: 'list',
    allowBlank: true,
    formulae: [`"${RETURN_REASONS.map((reason) => reason.label).join(',')}"`],
  });
  [14, 22, 12, 45, 24, 24].forEach((width, index) => { sheet.getColumn(index + 1).width = width; });
  sheet.getColumn(1).numFmt = '@';
  sheet.getColumn(2).numFmt = '@';
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export interface ReturnImportRecordRow {
  row: number;
  application_no: string;
  site_code: string;
  sku: string;
  qty: number;
  reason?: string;
  confirmer_name: string;
  confirmer_phone: string;
  submitted_at: string;
}

export async function buildReturnImportRecordBuffer(rows: ReturnImportRecordRow[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const headerStyle: Partial<ExcelJS.Style> = {
    font: { bold: true },
    fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } },
  };
  const headers = ['Excel 行', '申請編號', 'Site Code', 'SKU', 'QTY', 'Reason', '確認人姓名', '確認人電話', '已收件時間'];
  const bySite = new Map<string, ReturnImportRecordRow[]>();
  for (const row of rows) {
    const siteRows = bySite.get(row.site_code) ?? [];
    siteRows.push(row);
    bySite.set(row.site_code, siteRows);
  }
  for (const site of [...bySite.keys()].sort()) {
    const sheet = workbook.addWorksheet(site.slice(0, 31));
    sheet.addRow(headers);
    headers.forEach((_, index) => { sheet.getCell(1, index + 1).style = headerStyle; });
    for (const row of bySite.get(site)!) {
      sheet.addRow([
        row.row,
        row.application_no,
        row.site_code,
        row.sku,
        row.qty,
        returnReasonLabel(row.reason) || row.reason || '',
        sanitizeExcelCell(row.confirmer_name),
        sanitizeExcelCell(row.confirmer_phone),
        row.submitted_at,
      ]);
    }
    [10, 32, 14, 24, 10, 45, 24, 24, 24].forEach((width, index) => { sheet.getColumn(index + 1).width = width; });
  }
  if (workbook.worksheets.length === 0) {
    const sheet = workbook.addWorksheet('Import Record');
    sheet.addRow(headers);
    headers.forEach((_, index) => { sheet.getCell(1, index + 1).style = headerStyle; });
    [10, 32, 14, 24, 10, 45, 24, 24, 24].forEach((width, index) => { sheet.getColumn(index + 1).width = width; });
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export interface ReturnExportRow {
  application_no: string;
  application_date: string;
  site_code: string;
  sku: string;
  qty: number | null;
  reason: string | null;
  confirmer_name: string | null;
  confirmer_phone: string | null;
}

/** Builds the eight-column Buyer return-goods export workbook. */
export function buildReturnExportBuffer(rows: ReturnExportRow[]): Promise<Buffer> {
  return (async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(RETURN_SHEET);
    sheet.addRow([...RETURN_EXPORT_COLUMNS]);
    const headerStyle: Partial<ExcelJS.Style> = {
      font: { bold: true },
      fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } },
    };
    RETURN_EXPORT_COLUMNS.forEach((_, index) => { sheet.getCell(1, index + 1).style = headerStyle; });
    for (const row of rows) {
      sheet.addRow([
        row.application_no,
        toHKDateString(row.application_date),
        row.site_code,
        row.sku,
        row.qty,
        returnReasonLabel(row.reason) || row.reason || '',
        sanitizeExcelCell(row.confirmer_name ?? ''),
        sanitizeExcelCell(row.confirmer_phone ?? ''),
      ]);
    }
    [32, 18, 14, 24, 10, 45, 24, 24].forEach((width, index) => { sheet.getColumn(index + 1).width = width; });
    return Buffer.from(await workbook.xlsx.writeBuffer());
  })();
}

export async function buildAuditExportBuffer(
  rows: Array<{
    application_no: string;
    version: number;
    actor_role: string;
    actor: string | null;
    ip: string | null;
    change_source: string;
    changed_at: string;
    data_before: Record<string, string | number | null> | null;
    data_after: Record<string, string | number | null>;
    export_batch_id?: string | null;
  }>,
  events: Array<{
    event_type: string;
    actor_role: string | null;
    actor: string | null;
    application_no: string | null;
    ip: string | null;
    metadata: unknown;
    created_at: string;
  }> = [],
  reviewEvents: Array<{
    application_no: string | null;
    event_type: string;
    actor_role: string;
    actor: string;
    review_round: number;
    reject_reason_label: string | null;
    reject_reason_note: string | null;
    remark: string | null;
    reason: string | null;
    ip: string | null;
    created_at: string;
  }> = [],
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Audit Report');

  sheet.addRow([
    '申請編號',
    '版本',
    '操作者角色',
    '操作者',
    'IP',
    '修改來源',
    '修改日期時間 (HK)',
    '匯出批次',
    '欄位',
    '修改前',
    '修改後',
  ]);

  for (const r of rows) {
    const fieldNames = Object.keys(r.data_after);
    for (const field of fieldNames) {
      const before = r.data_before?.[field] ?? '';
      const after = r.data_after[field] ?? '';
      if (before === after) continue;
      sheet.addRow([
        r.application_no,
        r.version,
        r.actor_role === 'admin' ? '管理員' : '申請人',
        r.actor ?? '',
        r.ip ?? '',
        r.change_source,
        toHKString(r.changed_at),
        r.export_batch_id ?? '',
        field,
        typeof before === 'number' ? before : sanitizeExcelCell(before),
        typeof after === 'number' ? after : sanitizeExcelCell(after),
      ]);
    }
  }

  const eventSheet = workbook.addWorksheet('Audit Events');
  eventSheet.addRow([
    '事件類型',
    '操作者角色',
    '操作者',
    '申請編號',
    'IP',
    '事件日期時間 (HK)',
    'Metadata',
  ]);
  for (const event of events) {
    eventSheet.addRow([
      event.event_type,
      event.actor_role ?? '',
      event.actor ?? '',
      event.application_no ?? '',
      event.ip ?? '',
      toHKString(event.created_at),
      event.metadata === null || event.metadata === undefined ? '' : sanitizeExcelCell(JSON.stringify(event.metadata)),
    ]);
  }

  const reviewSheet = workbook.addWorksheet('Review Events');
  reviewSheet.addRow([
    '申請編號',
    '事件',
    '審批回合',
    '操作者角色',
    '操作者',
    'IP',
    'Reject 原因',
    '補充說明',
    'Review Remark',
    'Override/Reopen 原因',
    '日期時間 (HK)',
  ]);
  for (const event of reviewEvents) {
    reviewSheet.addRow([
      event.application_no ?? '',
      event.event_type,
      event.review_round,
      event.actor_role,
      event.actor,
      event.ip ?? '',
      sanitizeExcelCell(event.reject_reason_label ?? ''),
      sanitizeExcelCell(event.reject_reason_note ?? ''),
      sanitizeExcelCell(event.remark ?? ''),
      sanitizeExcelCell(event.reason ?? ''),
      toHKString(event.created_at),
    ]);
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

/**
 * Buyer pending-review reminder workbook: one summary sheet (per Buyer: pending
 * submission count + distinct pending SKU count + SKU list) and one detail
 * sheet (one row per pending ND submission) plus an unassigned sheet.
 */
export async function buildReviewPendingBuffer(data: {
  buyers: Array<{ buyer_username: string; buyer_display_name: string; buyer_active: boolean; pending_submissions: number; pending_skus: number; skus: string[] }>;
  items: Array<{
    application_no: string;
    site_code: string;
    shop_snapshot: string | null;
    sku: string;
    rp_type: string | null;
    safety_stock: string | null;
    nd_code: string | null;
    remark: string | null;
    submitted_at: string;
    review_round: number;
    buyer_username: string | null;
    buyer_display_name: string | null;
  }>;
  unassigned: Array<{
    application_no: string;
    site_code: string;
    shop_snapshot: string | null;
    sku: string;
    submitted_at: string;
  }>;
}): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();

  const summarySheet = workbook.addWorksheet('Buyer 待審摘要');
  summarySheet.addRow(['Buyer', '顯示名稱', '狀態', '待審筆數', '待審 SKU 數', '待審 SKU 列表']);
  for (const buyer of data.buyers) {
    summarySheet.addRow([
      buyer.buyer_username,
      buyer.buyer_display_name,
      buyer.buyer_active ? '啟用' : '停用',
      buyer.pending_submissions,
      buyer.pending_skus,
      buyer.skus.join(', '),
    ]);
  }
  summarySheet.addRow([]);
  summarySheet.addRow(['合計', '', '', data.items.length, new Set(data.items.map((item) => item.sku)).size, '']);

  const detailSheet = workbook.addWorksheet('待審明細');
  detailSheet.addRow(['Buyer', 'Buyer 名稱', 'Site Code', '申請編號', 'SKU', 'RP Type', 'Safety stock', 'ND Code', 'Remark', '提交時間 (HK)', '審批回合']);
  for (const item of data.items) {
    detailSheet.addRow([
      item.buyer_username ?? '—',
      item.buyer_display_name ?? '',
      item.site_code,
      item.application_no,
      item.sku,
      item.rp_type ?? '',
      item.safety_stock ?? '',
      item.nd_code ?? '',
      sanitizeExcelCell(item.remark ?? ''),
      toHKString(item.submitted_at),
      item.review_round,
    ]);
  }

  if (data.unassigned.length > 0) {
    const orphanSheet = workbook.addWorksheet('未分配（無 Buyer）');
    orphanSheet.addRow(['Site Code', '申請編號', 'SKU', '提交時間 (HK)']);
    for (const item of data.unassigned) {
      orphanSheet.addRow([item.site_code, item.application_no, item.sku, toHKString(item.submitted_at)]);
    }
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}