/*!
 * zsnr-svg.js — 「各店沒回覆次數」匯出圖（JPG/PNG 用）
 *
 * 為什麼不用 ChartExport 的 DOM 重建：這張表有 12 欄、每格可能兩行字，
 * DOM→SVG 會用 element 邊界定位文字，遇到 <th><small> 及行內 badge 會疊字。
 * 這裡直接用固定欄寬畫一次，Excel 與圖片數字永遠一致。
 *
 * 對外 API（純函數，不碰 DOM）：
 *   globalThis.ZsnrSvg.build(rows, meta) → { svg, width, height }
 */
(() => {
  'use strict';

  const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft JhengHei", "PingFang TC", "Noto Sans TC", sans-serif';
  const W = 1120;
  const PAD = 24;
  const COLORS = {
    ink: '#0a3d69',
    body: '#253543',
    muted: '#66727f',
    faint: '#8a96a3',
    line: '#dbe7f2',
    zebra: '#f8fbfe',
    head: '#eef4fb',
    red: '#b42318',
    green: '#0a5c36',
    box: '#f8fbfe',
  };
  const COLS = [
    { label: '#', w: 42, align: 'right' },
    { label: 'Site', w: 72 },
    { label: '店舖', w: 160 },
    { label: 'OM', w: 88 },
    { label: '派發週次', sub: '已封存', w: 76, align: 'right' },
    { label: '沒回覆次數', w: 86, align: 'right' },
    { label: '完全／部分', w: 84, align: 'right' },
    { label: '回覆率', w: 70, align: 'right' },
    { label: '累計沒回覆 SKU', w: 110, align: 'right' },
    { label: '連續', w: 52, align: 'right' },
    { label: '最近沒回覆', w: 130 },
    { label: '本週待回覆', w: 100, align: 'right' },
  ];
  const TABLE_W = COLS.reduce((sum, c) => sum + c.w, 0);

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function rateText(value) {
    if (value == null || value === '') return '—';
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return `${(n * 100).toFixed(1)}%`;
  }

  function build(rows, meta) {
    const list = Array.isArray(rows) ? rows : [];
    const m = meta || {};
    const kpis = Array.isArray(m.kpis) ? m.kpis.slice(0, 4) : [];
    const kpiH = 66;
    const tableTop = 84 + kpiH + 24;
    const headerH = 36;
    const rowH = 30;
    const footerH = 66;
    const height = Math.ceil(tableTop + headerH + list.length * rowH + footerH + 12);
    const out = [];

    out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}" font-family="${esc(FONT)}" role="img" aria-label="各店沒回覆次數">`);
    out.push(`<rect x="0" y="0" width="${W}" height="${height}" fill="#ffffff"/>`);
    out.push(`<text x="${PAD}" y="40" fill="${COLORS.ink}" font-size="18" font-weight="700">各店沒回覆次數（由第一次至最新）</text>`);
    if (m.subtitle) {
      out.push(`<text x="${PAD}" y="62" fill="${COLORS.muted}" font-size="11.5">${esc(m.subtitle)}</text>`);
    }

    // KPI 四格
    const gap = 10;
    const boxW = (W - PAD * 2 - gap * 3) / 4;
    kpis.forEach((k, i) => {
      const x = PAD + i * (boxW + gap);
      out.push(`<rect x="${x.toFixed(1)}" y="84" width="${boxW.toFixed(1)}" height="${kpiH}" rx="10" fill="${COLORS.box}" stroke="${COLORS.line}" stroke-width="1"/>`);
      out.push(`<text x="${(x + 12).toFixed(1)}" y="112" fill="${COLORS.body}" font-size="22" font-weight="800">${esc(k.value)}</text>`);
      out.push(`<text x="${(x + 12).toFixed(1)}" y="130" fill="${COLORS.muted}" font-size="11" font-weight="600">${esc(k.label || '')}</text>`);
      if (k.sub) {
        out.push(`<text x="${(x + 12).toFixed(1)}" y="143" fill="${COLORS.faint}" font-size="10">${esc(k.sub)}</text>`);
      }
    });

    // 表頭
    out.push(`<rect x="${PAD}" y="${tableTop}" width="${TABLE_W}" height="${headerH}" fill="${COLORS.head}"/>`);
    let x = PAD;
    COLS.forEach((col) => {
      const anchor = col.align === 'right' ? 'end' : 'start';
      const tx = col.align === 'right' ? x + col.w - 10 : x + 10;
      const base = tableTop + (col.sub ? 20 : 23);
      out.push(`<text x="${tx}" y="${base}" fill="${COLORS.ink}" font-size="11.5" font-weight="700" text-anchor="${anchor}">${esc(col.label)}</text>`);
      if (col.sub) {
        out.push(`<text x="${tx}" y="${base + 12}" fill="${COLORS.faint}" font-size="9.5" text-anchor="${anchor}">${esc(col.sub)}</text>`);
      }
      x += col.w;
    });

    // 資料列
    list.forEach((r, i) => {
      const y = tableTop + headerH + i * rowH;
      if (i % 2 === 1) {
        out.push(`<rect x="${PAD}" y="${y}" width="${TABLE_W}" height="${rowH}" fill="${COLORS.zebra}"/>`);
      }
      out.push(`<line x1="${PAD}" y1="${y + rowH}" x2="${PAD + TABLE_W}" y2="${y + rowH}" stroke="#eef2f6" stroke-width="1"/>`);

      const missed = num(r.missed_weeks);
      const missedColor = missed === 0 ? COLORS.green : COLORS.red;
      const cells = [
        String(i + 1),
        r.site_code || '',
        r.shop || '—',
        r.om || '—',
        String(num(r.required_weeks)),
        String(missed),
        `${num(r.missed_full_weeks)} / ${num(r.missed_partial_weeks)}`,
        rateText(r.reply_rate),
        String(num(r.items_missed)),
        String(num(r.streak)),
        null, // 最近沒回覆（兩行，另畫）
        num(r.open_pending) > 0 ? `${num(r.open_pending)} / ${num(r.open_total)}` : '—',
      ];

      let cx = PAD;
      cells.forEach((value, ci) => {
        const col = COLS[ci];
        if (value !== null) {
          const anchor = col.align === 'right' ? 'end' : 'start';
          const tx = col.align === 'right' ? cx + col.w - 10 : cx + 10;
          let color = COLORS.body;
          let weight = '500';
          if (ci === 1) { color = COLORS.ink; weight = '700'; }
          if (ci === 5) { color = missedColor; weight = '800'; }
          if (ci === 7) {
            const hasRate = r.reply_rate !== null && r.reply_rate !== undefined && r.reply_rate !== '';
            const rate = hasRate ? Number(r.reply_rate) : NaN;
            if (Number.isFinite(rate)) {
              if (rate >= 1) color = COLORS.green;
              else if (rate < 0.5) { color = COLORS.red; weight = '700'; }
            }
          }
          if (ci === 11 && num(r.open_pending) > 0) { color = COLORS.red; weight = '700'; }
          out.push(`<text x="${tx}" y="${y + 19}" fill="${color}" font-size="11.5" font-weight="${weight}" text-anchor="${anchor}">${esc(value)}</text>`);
        }
        cx += col.w;
      });

      // 最近沒回覆：週次 + 日期（放得落就兩行，否則只畫週次）
      const lastX = PAD + COLS.slice(0, 10).reduce((sum, c) => sum + c.w, 0) + 10;
      if (r.last_missed_week) {
        out.push(`<text x="${lastX}" y="${y + 13}" fill="${COLORS.body}" font-size="11" font-weight="600">${esc(r.last_missed_week)}</text>`);
        if (r.last_missed_date) {
          out.push(`<text x="${lastX}" y="${y + 25}" fill="${COLORS.faint}" font-size="9.5">${esc(r.last_missed_date)}</text>`);
        }
      } else {
        out.push(`<text x="${lastX}" y="${y + 19}" fill="${COLORS.faint}" font-size="11">—</text>`);
      }
    });

    // 外框＋直線
    out.push(`<rect x="${PAD}" y="${tableTop}" width="${TABLE_W}" height="${headerH + list.length * rowH}" fill="none" stroke="${COLORS.line}" stroke-width="1" rx="4"/>`);
    let vx = PAD;
    COLS.slice(0, -1).forEach((col) => {
      vx += col.w;
      out.push(`<line x1="${vx}" y1="${tableTop}" x2="${vx}" y2="${tableTop + headerH + list.length * rowH}" stroke="#eef2f6" stroke-width="1"/>`);
    });

    // 口徑兩行（圖片會單獨傳閱，不能只靠畫面上的卡片說明）
    const noteY = tableTop + headerH + list.length * rowH + 20;
    out.push(`<text x="${PAD}" y="${noteY}" fill="${COLORS.muted}" font-size="9.5">口徑：只計已封存且需要回覆的週次；該週仍有未回覆 SKU＝1 次（部分或全部同樣 1 次）。</text>`);
    out.push(`<text x="${PAD}" y="${noteY + 14}" fill="${COLORS.muted}" font-size="9.5">「本週無須回覆」及未封存最新一週不計次數；回覆率＝（累計派發 SKU − 累計沒回覆 SKU）÷ 累計派發 SKU。</text>`);

    // 頁腳
    const footerY = noteY + 40;
    out.push(`<text x="${PAD}" y="${footerY}" fill="${COLORS.faint}" font-size="10">RP Connect · NDRF Portal</text>`);
    if (m.stamp) {
      out.push(`<text x="${PAD + TABLE_W}" y="${footerY}" fill="${COLORS.faint}" font-size="10" text-anchor="end">${esc(m.stamp)}</text>`);
    }
    out.push('</svg>');

    return { svg: out.join(''), width: W, height };
  }

  globalThis.ZsnrSvg = { build, version: '1.0.0' };
})();
