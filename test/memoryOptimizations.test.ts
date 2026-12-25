import { describe, expect, it } from 'vitest';
import { PassThrough } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { unlink, writeFile } from 'node:fs/promises';
import JSZip from 'jszip';
import ExcelJS from 'exceljs';
import { toNodeBuffer } from '../src/lib/buffer.js';
import { createSemaphore } from '../src/lib/concurrency.js';
import {
  openZipSource,
  ZipPartialInvalidError,
} from '../src/lib/zipPartial.js';
import { parseZeroSalesSkuSummaryWorkbook } from '../src/lib/zeroSalesSkuSummary.js';
import { writeS27SkuExcelToStream } from '../src/lib/s27Export.js';
import type { S27SkuRow } from '../src/services/s27Dashboard.js';

describe('toNodeBuffer', () => {
  it('returns the exact same Buffer instance without copying', () => {
    const buf = Buffer.from('hello-ndrf');
    expect(toNodeBuffer(buf)).toBe(buf);
  });

  it('converts Uint8Array and ArrayBuffer to a Buffer with identical bytes', () => {
    const u8 = new Uint8Array([1, 2, 3, 4]);
    const fromU8 = toNodeBuffer(u8);
    expect(Buffer.isBuffer(fromU8)).toBe(true);
    expect([...fromU8]).toEqual([1, 2, 3, 4]);

    const ab = u8.buffer.slice(0);
    const fromAb = toNodeBuffer(ab);
    expect(Buffer.isBuffer(fromAb)).toBe(true);
    expect([...fromAb]).toEqual([1, 2, 3, 4]);
  });
});

describe('createSemaphore', () => {
  it('enforces max concurrency and releases slot even when a task throws', async () => {
    const sem = createSemaphore(2);
    let active = 0;
    let peak = 0;

    const tasks = Array.from({ length: 6 }, (_, i) =>
      sem.run(async () => {
        active += 1;
        if (active > peak) peak = active;
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        if (i === 1) throw new Error('boom');
        return i;
      }),
    );

    const results = await Promise.allSettled(tasks);
    expect(peak).toBeLessThanOrEqual(2);
    expect(sem.getActive()).toBe(0);
    expect(sem.getQueued()).toBe(0);
    expect(results[1]?.status).toBe('rejected');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
  });
});

describe('zipPartial', () => {
  it('reads and streams entries from both Buffer and file path, enforcing maxBytes', async () => {
    const zip = new JSZip();
    const bigText = 'A'.repeat(2048);
    zip.file('xl/workbook.xml', '<workbook/>');
    zip.file('big.txt', bigText);
    zip.file('empty.txt', '');
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const tmpPath = path.join(os.tmpdir(), `ndrf-zip-test-${Date.now()}.xlsx`);
    await writeFile(tmpPath, buf);

    try {
      for (const source of [buf, tmpPath]) {
        const archive = await openZipSource(source);
        try {
          expect(archive.hasEntry('xl/workbook.xml')).toBe(true);
          expect(archive.hasEntry('missing.xml')).toBe(false);
          expect(await archive.readEntryUtf8('xl/workbook.xml', 1024)).toBe('<workbook/>');
          expect(await archive.readEntryUtf8('missing.xml', 1024)).toBeNull();
          expect(await archive.readEntryUtf8('empty.txt', 1024)).toBe('');

          // Enforce maxBytes zip-bomb cap
          await expect(archive.readEntryBuffer('big.txt', 512)).rejects.toThrow('ZIP_ENTRY_TOO_LARGE');

          // Stream read
          const stream = await archive.openEntryStream('big.txt');
          expect(stream).not.toBeNull();
          const chunks: Buffer[] = [];
          for await (const c of stream!) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
          expect(Buffer.concat(chunks).toString('utf8')).toBe(bigText);
        } finally {
          await archive.close();
        }
      }
    } finally {
      await unlink(tmpPath).catch(() => undefined);
    }
  });

  it('rejects non-zip input with ZipPartialInvalidError', async () => {
    await expect(openZipSource(Buffer.from('not a zip at all'))).rejects.toBeInstanceOf(
      ZipPartialInvalidError,
    );
  });
});

describe('parseZeroSalesSkuSummaryWorkbook (file path & streaming)', () => {
  it('streams a 2,500-row 61-column vendor XML file from disk accurately', async () => {
    const headers = Array.from({ length: 61 }, (_, i) => {
      if (i === 0) return 'Item';
      if (i === 2) return 'Buyer';
      if (i === 3) return 'Brand';
      if (i === 4) return 'SKU';
      if (i === 5) return 'SKU Desc';
      if (i === 18) return 'No. of Shop Carry';
      if (i === 28) return 'No. of Overstock Shop (P90D 0 Sales)';
      if (i === 48) return 'Sold Qty (P90D)';
      return `Col${i}`;
    });
    const rowCount = 2500;
    const parts: string[] = [
      '<?xml version="1.0" encoding="utf-8"?><x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>',
      `<x:row>${headers.map((h) => `<x:c t="inlineStr"><x:is><x:t>${h}</x:t></x:is></x:c>`).join('')}</x:row>`,
    ];
    for (let r = 0; r < rowCount; r += 1) {
      parts.push(
        `<x:row>${headers.map((h) => {
          if (h === 'Item') return '<x:c t="inlineStr"><x:is><x:t>A</x:t></x:is></x:c>';
          if (h === 'SKU') return `<x:c t="inlineStr"><x:is><x:t>SKU${String(r).padStart(5, '0')}</x:t></x:is></x:c>`;
          if (h === 'No. of Shop Carry') return '<x:c><x:v>90</x:v></x:c>';
          if (h === 'No. of Overstock Shop (P90D 0 Sales)') return '<x:c><x:v>12</x:v></x:c>';
          if (h === 'Sold Qty (P90D)') return `<x:c><x:v>${r}</x:v></x:c>`;
          return '<x:c/>';
        }).join('')}</x:row>`,
      );
    }
    parts.push('</x:sheetData></x:worksheet>');

    const zip = new JSZip();
    zip.file(
      'xl/workbook.xml',
      '<?xml version="1.0" encoding="utf-8"?><x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheets><x:sheet name="Export" sheetId="1"/></x:sheets></x:workbook>',
    );
    zip.file('xl/worksheets/sheet1.xml', parts.join(''));
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const tmpPath = path.join(os.tmpdir(), `ndrf-sku-stream-${Date.now()}.xlsx`);
    await writeFile(tmpPath, buf);

    try {
      const parsed = await parseZeroSalesSkuSummaryWorkbook(tmpPath, 30_000);
      expect(parsed.ok).toBe(true);
      expect(parsed.totalRows).toBe(rowCount);
      expect(parsed.rows).toHaveLength(rowCount);
      expect(parsed.rows![0]).toMatchObject({ sku: 'SKU00000', carry_shops: 90, zero_sale_shops: 12, sold_qty_p90d: 0 });
      expect(parsed.rows![rowCount - 1]).toMatchObject({ sku: 'SKU02499', sold_qty_p90d: 2499 });
    } finally {
      await unlink(tmpPath).catch(() => undefined);
    }
  });
});

describe('writeS27SkuExcelToStream', () => {
  it('streams watermark, frozen panes, autoFilter and conditional colors cleanly', async () => {
    const sampleRows: S27SkuRow[] = [
      {
        sku: '110087702002',
        brand: 'BRAND A',
        desc_text: 'SERUM',
        buyer: '108 - Wennie',
        is_pl: false,
        mch1: '01 - SKIN CARE',
        mch2: '0101 - FACE',
        tier: '長尾精簡候選',
        quadrant: '🟡 帶病主力',
        prob_level: 'P1 嚴重',
        score: 65,
        main_prob: '長尾有在途',
        alert_tag: '截停 PO',
        sales_12m: 100000,
        gp_12m: -5000,
        gp_pct: -0.05,
        stock_cost: 50000,
        gmroi: 0.8,
        shop_gmroi: 1.1,
        po_qty: 50,
        blocked_qty: 0,
        turndays: 120,
        extra_json: { advice: '停單' },
      },
      {
        sku: '110334027001',
        brand: 'BRAND B',
        desc_text: 'MASK',
        buyer: '127 - Grace',
        is_pl: true,
        mch1: '01 - SKIN CARE',
        mch2: '0101 - FACE',
        tier: '核心保留',
        quadrant: '🟢 健康主力',
        prob_level: '正常',
        score: 5,
        main_prob: '',
        alert_tag: '',
        sales_12m: 500000,
        gp_12m: 200000,
        gp_pct: 0.4,
        stock_cost: 60000,
        gmroi: 3.33,
        shop_gmroi: 4.5,
        po_qty: 0,
        blocked_qty: 0,
        turndays: 45,
        extra_json: { advice: '維持' },
      },
    ];

    const pass = new PassThrough();
    const chunks: Buffer[] = [];
    const done = new Promise<Buffer>((resolve, reject) => {
      pass.on('data', (c: Buffer) => chunks.push(c));
      pass.on('end', () => resolve(Buffer.concat(chunks)));
      pass.on('error', reject);
    });
    await writeS27SkuExcelToStream(pass, '2026-12-06', sampleRows, {
      actor: 'EXEC01',
      displayName: '管理層',
      role: 'exec',
      ip: '127.0.0.1',
      exportedAt: new Date('2026-12-06T08:00:00Z'),
    });
    const buf = await done;

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as never);
    const ws = wb.getWorksheet('SKU 保留建議明細')!;
    expect(ws.rowCount).toBe(5);
    expect(String(ws.getCell(1, 1).value)).toContain('EXEC01');
    expect(ws.views[0]).toMatchObject({ state: 'frozen', ySplit: 3 });
    expect(ws.autoFilter).toBe('A3:X3');
    // Conditional coloring preserved
    expect((ws.getRow(4).getCell(10).fill as ExcelJS.FillPattern)?.fgColor?.argb).toBe('FFFDECEA');
    expect((ws.getRow(4).getCell(15).fill as ExcelJS.FillPattern)?.fgColor?.argb).toBe('FFFDECEA');
    expect((ws.getRow(4).getCell(20).fill as ExcelJS.FillPattern)?.fgColor?.argb).toBe('FFFDECEA');
    expect((ws.getRow(5).getCell(10).fill as ExcelJS.FillPattern)?.fgColor?.argb).toBe('FFEAFAF1');
    expect((ws.getRow(5).getCell(17).fill as ExcelJS.FillPattern)?.fgColor?.argb).toBe('FFEAFAF1');
  });
});
