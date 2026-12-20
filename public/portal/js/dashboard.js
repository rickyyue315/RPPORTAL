/* Store 存貨走勢（唯讀；後端以登入店舖強制過濾，前端不會也無法查別店數據） */
(() => {
  const $ = (id) => document.getElementById(id);
  const p = window.portal;
  const COLOR_SELF = '#0f5c9c';
  const COLOR_D_ITEM = '#d97706';
  const COLOR_COMPANY = '#94a3b8';
  /** 趨勢圖顯示最近幾個月（店舖端固定 12 個月） */
  const CHART_MONTHS = 12;

  let loading = false;
  let currentSite = '';
  /** 走勢圖口徑：ratio = 不良存貨佔比；d_item = D item 佔比 */
  let chartMetric = 'ratio';
  let healthMode = 'pct';
  let lastStockState = null;
  let diagTipEl = null;

  /** 'YYYY-MM-DD' 往前推 n 個月；月底自動夾到該月最後一日 */
  function monthsBefore(dateStr, n) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ''));
    if (!m) return '';
    const target = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 - n, 1));
    const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
    target.setUTCDate(Math.min(Number(m[3]), lastDay));
    const mm = String(target.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(target.getUTCDate()).padStart(2, '0');
    return `${target.getUTCFullYear()}-${mm}-${dd}`;
  }

  /* ---------- 數值工具（PG numeric 可能以字串回傳） ---------- */

  function num(value) {
    if (value == null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function firstNum(list) {
    for (let i = 0; i < list.length; i += 1) {
      const n = num(list[i]);
      if (n !== null) return n;
    }
    return null;
  }

  function fmtMoney(value) {
    const n = num(value);
    if (n === null) return '—';
    return `$${Math.round(n).toLocaleString('en-US')}`;
  }

  function fmtRatio(value) {
    const n = num(value);
    if (n === null) return '—';
    // 後端 ratio 是 0–1 的小數（例如 0.083895），顯示時才乘 100
    return `${(n * 100).toFixed(2)}%`;
  }

  function fmtPt(value) {
    const n = num(value);
    if (n === null) return '—';
    const sign = n > 0 ? '+' : '';
    return `${sign}${n.toFixed(2)}pt`;
  }

  function wowClass(value) {
    const n = num(value);
    if (n === null) return '';
    if (n > 0.0001) return 'dash-worse';
    if (n < -0.0001) return 'dash-better';
    return '';
  }

  function wowArrow(value) {
    const n = num(value);
    if (n === null) return '';
    if (n > 0.0001) return '▲ ';
    if (n < -0.0001) return '▼ ';
    return '＝ ';
  }

  function dashDate(value) {
    const s = String(value == null ? '' : value).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    return `${s.slice(5, 7)}/${s.slice(8, 10)}`;
  }

  function kindLabel(kind) {
    if (kind === 'month_end') return '月結';
    if (kind === 'ad_hoc') return '臨時';
    return '週更';
  }

  /** 依 report_date 升序排好的原始 rows（保留全部欄位，KPI 要用）。 */
  function sortedRows(list) {
    return (Array.isArray(list) ? list.slice() : [])
      .filter((row) => row && row.report_date)
      .sort((a, b) => String(a.report_date).localeCompare(String(b.report_date)));
  }

  function fmtSubMoney(value) {
    const n = num(value);
    return n === null ? '' : fmtCompactMoney(n);
  }

  function fmtRatioTip(numVal, denVal) {
    if (numVal === null || denVal === null) return '';
    return `${fmtCompactMoney(numVal)} / ${fmtCompactMoney(denVal)}`;
  }

  function toPoints(rows, key, opts) {
    const o = opts || {};
    const showLabel = typeof o.showLabel === 'function' ? o.showLabel : null;
    return rows.map((row) => ({
      date: row.report_date,
      value: num(row[key || 'ratio']),
      ...(o.subKey ? { subLabel: fmtSubMoney(row[o.subKey]) } : {}),
      ...(o.subKey && o.denKey ? { tip: fmtRatioTip(num(row[o.subKey]), num(row[o.denKey])) } : {}),
      ...(showLabel ? { showLabel: showLabel(row) } : {}),
    }));
  }

  /* ---------- 畫面 ---------- */

  function showError(message, type) {
    p.showAlert($('dash_error'), type || 'error', p.escapeHtml(message));
  }

  function clearError() {
    const box = $('dash_error');
    if (box) box.innerHTML = '';
  }

  function kpiCard(label, value, sub, tone, subNote) {
    const subHtml = [sub || '', subNote || ''].filter(Boolean).join('｜');
    return `<div class="dash-kpi">
      <div class="dash-kpi-value ${tone || ''}">${value}</div>
      <div class="dash-kpi-label">${label}</div>
      ${subHtml ? `<div class="dash-kpi-sub">${subHtml}</div>` : ''}
    </div>`;
  }

  /**
   * KPI 副標用的增減文字（HTML）：綠＝下降（改善）、紅＝上升（轉差）。
   * 顏色只落在這段文字，數值本身保持深色。
   */
  function deltaNote(value, label) {
    const n = num(value);
    if (n === null) return `<span class="dash-muted">${label}暫無對比</span>`;
    return `${label} <span class="${wowClass(n)}">${wowArrow(n)}${fmtPt(n)}</span>`;
  }

  function renderEmpty(title, text) {
    const card = $('dash_empty_card');
    if (card) card.hidden = false;
    const titleEl = $('dash_empty_title');
    if (titleEl) titleEl.textContent = title;
    const textEl = $('dash_empty_text');
    if (textEl) textEl.textContent = text;
    const kpi = $('dash_kpi');
    if (kpi) kpi.innerHTML = '';
    const chartCard = $('dash_chart_card');
    if (chartCard) chartCard.hidden = true;
    const diagGrid = $('dash_diag_grid');
    if (diagGrid) diagGrid.hidden = true;
  }

  function showSections() {
    const empty = $('dash_empty_card');
    if (empty) empty.hidden = true;
    const chartCard = $('dash_chart_card');
    if (chartCard) chartCard.hidden = false;
    const diagGrid = $('dash_diag_grid');
    if (diagGrid) diagGrid.hidden = false;
  }

  function renderSiteInfo(site, lastRow) {
    // 合併頁用 dash_site_info（避免與零銷售頁的 site_info 撞 id）；獨立頁仍可用 site_info
    const box = $('dash_site_info') || $('site_info');
    if (!box) return;
    const date = lastRow ? String(lastRow.report_date).slice(0, 10) : '';
    box.innerHTML = `<div class="dash-site-code">店舖 Site Code：<b>${p.escapeHtml(site)}</b></div>`
      + `<div class="hint">${date
        ? `最新一期：<b>${p.escapeHtml(date)}</b>（${p.escapeHtml(lastRow.report_kind_label || kindLabel(lastRow.report_kind))}）`
        : '尚未有存貨報表'}</div>`;
  }

  function renderKpi(data, rows) {
    const wrap = $('dash_kpi');
    if (!wrap) return;
    const last = rows.length ? rows[rows.length - 1] : null;
    const prev = rows.length > 1 ? rows[rows.length - 2] : null;
    const kpi = data.kpi || {};
    const soh = firstNum([
      kpi.total_soh, kpi.shop_stock_value, kpi.shop_stock_value_cm, kpi.soh, kpi.latest_soh,
      last && last.total_soh, last && last.shop_stock_value,
    ]);
    const excess = firstNum([
      kpi.total_excess, kpi.deadstock_value, kpi.excess_value, kpi.excess_value_0sale, kpi.latest_excess,
      last && last.total_excess, last && last.deadstock_value,
    ]);
    const ratio = firstNum([kpi.ratio, kpi.latest_ratio, last && last.ratio]);
    const prevRatio = prev ? num(prev.ratio) : null;
    const wow = firstNum([kpi.wow_delta_pt, kpi.wow, last && last.wow_delta_pt])
      ?? (ratio !== null && prevRatio !== null ? (ratio - prevRatio) * 100 : null);
    // 不良存貨 SKU ÷ 店內貨品 SKU（小數）；分母 No. of SKU Carry = RF + ND with Stock
    const ovsRatio = firstNum([kpi.ovs_carry_ratio, last && last.ovs_carry_ratio]);
    const companyOvs = firstNum([kpi.company_ovs_carry_ratio]);
    const vsCompany = ovsRatio !== null && companyOvs !== null ? (ovsRatio - companyOvs) * 100 : null;
    // D item 佔比 = D item 存貨值 ÷ 店舖存貨值；同時顯示 D item 存貨值、件數及 Turnday (90D COGS)
    const dItemQty = firstNum([kpi.total_d_item_qty, last && last.d_item_qty]);
    const dItemVal = firstNum([kpi.total_d_item_value, last && last.d_item_value]);
    const dItemTurnday = firstNum([kpi.d_item_turnday, last && last.d_item_turnday]);
    const companyDItemTurnday = firstNum([kpi.company_d_item_turnday]);
    const dItemRatio = firstNum([kpi.d_item_ratio, last && last.d_item_ratio]);
    const companyDItem = firstNum([kpi.company_d_item_ratio]);
    const dItemVsCompany = dItemRatio !== null && companyDItem !== null ? (dItemRatio - companyDItem) * 100 : null;
    const fmtIntVal = (v) => (v === null ? '—' : Math.round(v).toLocaleString('en-US'));
    const dateLabel = last ? `${dashDate(last.report_date)} 期` : '';
    const zeroDivide = ratio === null && soh !== null && Math.abs(soh) < 0.005;

    wrap.innerHTML = [
      kpiCard('店舖存貨值（CM）', fmtMoney(soh), dateLabel),
      kpiCard('不良存貨值（P90D 0 Sales）', fmtMoney(excess), dateLabel),
      kpiCard('不良存貨佔比', zeroDivide ? '—' : fmtRatio(ratio),
        zeroDivide ? '店舖存貨值為 0，佔比不適用'
          : (wow === null ? '需要至少 2 期資料才有 WoW' : ''),
        '',
        wow === null ? '' : deltaNote(wow, '較上一期')),
      kpiCard('不良存貨 SKU ÷ 店內貨品 SKU', fmtRatio(ovsRatio),
        ovsRatio === null
          ? '需要有效 SKU Carry 數據'
          : (companyOvs === null ? '全公司暫無對比數據' : `全公司 ${fmtRatio(companyOvs)}`),
        '',
        ovsRatio === null || vsCompany === null ? '' : deltaNote(vsCompany, '較全公司')),
      kpiCard('D item 佔比', fmtRatio(dItemRatio),
        dItemRatio === null
          ? '最新一期尚未有 D item 數據'
          : [
              dItemVal !== null ? `D item ${fmtMoney(dItemVal)}` : '',
              companyDItem === null ? '' : `全公司 ${fmtRatio(companyDItem)}`,
            ].filter(Boolean).join('｜'),
        '',
        dItemRatio === null || dItemVsCompany === null ? '' : deltaNote(dItemVsCompany, '較全公司')),
      kpiCard('D item Shop Turnday (90D COGS)', dItemTurnday === null ? '—' : `${fmtIntVal(dItemTurnday)} 日`,
        dItemTurnday === null && dItemQty === null
          ? '最新一期尚未有 D item 數據'
          : [
              dItemQty !== null ? `存貨件數 ${fmtIntVal(dItemQty)}` : '',
              companyDItemTurnday !== null ? `全公司 ${fmtIntVal(companyDItemTurnday)} 日` : '',
            ].filter(Boolean).join('｜')),
    ].join('');
  }

  function renderChart(points, companyPoints, companyAvg) {
    const el = $('dash_chart');
    const legend = $('dash_legend');
    const note = $('dash_chart_note');
    const period = $('dash_chart_period');
    const titleEl = $('dash_chart_title');
    if (!el) return;
    const isDItem = chartMetric === 'd_item';
    if (titleEl) titleEl.textContent = isDItem ? '每週 D item 佔比' : '每週不良存貨佔比';
    if (note) note.textContent = '';
    if (period) period.textContent = '';
    if (legend) {
      const mainColor = isDItem ? COLOR_D_ITEM : COLOR_SELF;
      const mainName = isDItem ? '本店 D item 佔比' : '本店佔比';
      const subNote = isDItem ? '下排＝D item 存貨值' : '下排＝不良存貨值';
      legend.innerHTML = `<span class="dash-legend-item"><i class="dash-line" style="border-top-color:${mainColor}" aria-hidden="true"></i>${mainName}</span>`
        + '<span class="dash-legend-item"><i class="dash-line dash-line--company" aria-hidden="true"></i>全公司合計（加權）</span>'
        + `<span class="dash-legend-item hint">點上標示：上排佔比 % · ${subNote}</span>`;
    }

    // 只畫最近 12 個月：資料永久保留，但店舖端一條幾年的線反而讀不到走勢
    const latest = [].concat(points, companyPoints)
      .map((row) => String(row.date || '').slice(0, 10))
      .filter(Boolean)
      .sort()
      .pop() || '';
    const cutoff = latest ? monthsBefore(latest, CHART_MONTHS) : '';
    if (cutoff) {
      points = points.filter((row) => String(row.date || '').slice(0, 10) >= cutoff);
      companyPoints = companyPoints.filter((row) => String(row.date || '').slice(0, 10) >= cutoff);
    }

    if (isDItem) {
      points = points.filter((row) => row.value !== null);
      companyPoints = companyPoints.filter((row) => row.value !== null);
    }

    const usable = points.filter((row) => row.value !== null);
    const companyUsable = companyPoints.filter((row) => row.value !== null);
    const chartApi = globalThis.ChartLite;

    if (!usable.length) {
      if (chartApi) chartApi.clear(el); else el.innerHTML = '';
      if (isDItem) {
        el.innerHTML = '<div class="ct-empty">最近 12 個月暫無 D item 佔比數據，待 RP Team 上載 D item Value 報表後會自動顯示。</div>';
        return;
      }
      renderEmpty('本週未收到此店數據', 'RP Team 在最新的 I14「By Shop」報表未見到你的店舖（或該期店舖存貨值為 0），所以暫時沒有佔比可以顯示。下週報表上載後會自動更新；如有疑問請聯絡 RP Team。');
      return;
    }

    if (usable.length === 1) {
      // 只有 1 期：不畫折線（單點不構成走勢），只給文字說明
      if (chartApi) chartApi.clear(el); else el.innerHTML = '';
      el.innerHTML = '<div class="ct-empty">目前只有 1 期資料，下週上載後會顯示走勢。</div>';
      if (period) period.textContent = String(usable[0].date).slice(0, 10);
      if (note) {
        note.textContent = `本期${isDItem ? ' D item ' : ''}佔比 ${fmtRatio(usable[0].value)}`
          + (!isDItem && companyAvg !== null ? `；全公司合計（加權）${fmtRatio(companyAvg)}。` : '。');
      }
      return;
    }

    if (!chartApi) {
      el.innerHTML = '<div class="ct-empty">圖表元件未載入，請重新整理頁面。</div>';
      return;
    }

    if (period) {
      period.textContent = `${String(usable[0].date).slice(0, 10)} 至 ${String(usable[usable.length - 1].date).slice(0, 10)}，共 ${usable.length} 期`;
    }

    const chartSeries = [{
      key: 'shop',
      label: isDItem ? '本店 D item 佔比' : '本店佔比',
      color: isDItem ? COLOR_D_ITEM : COLOR_SELF,
      points,
    }];
    if (companyUsable.length) {
      chartSeries.push({
        key: 'company',
        label: '全公司合計(加權)',
        color: COLOR_COMPANY,
        dashed: true,
        points: companyPoints,
      });
    }

    chartApi.renderLine(el, {
      series: chartSeries,
      height: 285,
      emptyText: '暫無佔比數據',
      yFormat: (v) => `${(Number(v) * 100).toFixed(1)}%`,
      tipFormat: (v) => fmtRatio(v),
      valueLabels: true,
      smartLabels: true,
      labelSeries: [0],
      labelFormat: (v) => fmtRatio(v),
      ariaLabel: `本店${isDItem ? 'D item' : '不良存貨'}佔比趨勢，共 ${usable.length} 期，最新 ${fmtRatio(usable[usable.length - 1].value)}`,
    });

    const gaps = points.length - usable.length;
    const parts = [];
    if (gaps) {
      parts.push(isDItem
        ? `有 ${gaps} 期未上載 D item 報表（或存貨值為 0），該期斷線，不會當成 0%。`
        : `有 ${gaps} 期店舖存貨值為 0（除零），該期斷線，不會當成 0%。`);
    }
    parts.push('點或懸停圖表可看該期數值。');
    if (note) note.textContent = parts.join('');
  }

  function renderCurrentChart() {
    if (!lastStockState) return;
    const isDItem = chartMetric === 'd_item';
    const key = isDItem ? 'd_item_ratio' : 'ratio';
    const subKey = isDItem ? 'd_item_value' : 'excess_value_0sale';
    const chartApi = globalThis.ChartLite;
    const showLabel = chartApi?.weeklyLabelVisibility?.(lastStockState.rows) || (() => true);
    renderChart(
      toPoints(lastStockState.rows, key, { subKey, denKey: 'shop_stock_value_cm', showLabel }),
      toPoints(lastStockState.companyRows, key),
      lastStockState.companyAvg,
    );
  }

  function ensureDiagTip() {
    if (diagTipEl && document.body.contains(diagTipEl)) return diagTipEl;
    const el = document.createElement('div');
    el.className = 'dash-diag-tip';
    el.hidden = true;
    document.body.appendChild(el);
    diagTipEl = el;
    return el;
  }

  function showDiagTip(evt, html) {
    const tip = ensureDiagTip();
    tip.innerHTML = html;
    tip.hidden = false;
    const pad = 12;
    const rect = tip.getBoundingClientRect();
    let x = evt.clientX + pad;
    let y = evt.clientY + pad;
    if (x + rect.width > window.innerWidth - 8) x = evt.clientX - rect.width - pad;
    if (y + rect.height > window.innerHeight - 8) y = evt.clientY - rect.height - pad;
    tip.style.left = `${Math.max(8, x)}px`;
    tip.style.top = `${Math.max(8, y)}px`;
  }

  function hideDiagTip() {
    if (diagTipEl) diagTipEl.hidden = true;
  }

  function fmtCompactMoney(value) {
    const n = num(value);
    if (n === null) return '—';
    const abs = Math.abs(n);
    if (abs >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
    return `$${Math.round(n).toLocaleString('en-US')}`;
  }

  /** 本店存貨效率四象限：顯示最近 6 期移動軌跡 ＋ 全公司加權基準十字線 */
  function renderStoreBubble() {
    const wrap = $('dash_bubble_wrap');
    const legend = $('dash_bubble_legend');
    const noteEl = $('dash_bubble_note');
    if (!wrap || !lastStockState) return;
    const rows = lastStockState.rows || [];
    const kpi = lastStockState.kpi || {};

    const pts = rows
      .map((r) => {
        const td = num(r.shop_turnday);
        const ratio = num(r.ratio);
        const soh = num(r.shop_stock_value_cm);
        if (td === null || td <= 0 || ratio === null || soh === null || soh <= 0) return null;
        return {
          date: String(r.report_date || '').slice(0, 10),
          kind: r.report_kind,
          turnday: td,
          ratioPct: ratio * 100,
          soh,
          excess0: num(r.excess_value_0sale) ?? 0,
          excessOver2: num(r.excess_value_over2) ?? 0,
        };
      })
      .filter(Boolean)
      .slice(-6);

    if (!pts.length) {
      wrap.innerHTML = '<div class="ct-empty">本店暫無有效的週轉日數（Turnday）及不良存貨佔比數據。</div>';
      if (legend) legend.innerHTML = '';
      if (noteEl) noteEl.textContent = '';
      return;
    }

    const benchTd = num(kpi.company_shop_turnday);
    const benchRatioPct = num(kpi.company_ratio) !== null ? num(kpi.company_ratio) * 100 : null;
    const allTd = pts.map((p) => p.turnday).concat(benchTd !== null ? [benchTd] : []);
    const allR = pts.map((p) => p.ratioPct).concat(benchRatioPct !== null ? [benchRatioPct] : []);
    const xMax = Math.max(60, Math.ceil((Math.max(...allTd) * 1.18) / 20) * 20);
    const yMax = Math.max(15, Math.ceil((Math.max(...allR) * 1.32) / 5) * 5);

    const W = 540;
    const H = 290;
    const padL = 44;
    const padR = 18;
    const padT = 26;
    const padB = 40;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const sx = (v) => padL + (Math.min(xMax, Math.max(0, v)) / xMax) * plotW;
    const sy = (v) => padT + plotH - (Math.min(yMax, Math.max(0, v)) / yMax) * plotH;

    let svg = `<svg class="dash-diag-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="本店存貨效率四象限">`;

    if (benchTd !== null && benchRatioPct !== null) {
      const bx = sx(benchTd);
      const by = sy(benchRatioPct);
      svg += `<rect x="${bx.toFixed(1)}" y="${padT}" width="${Math.max(0, W - padR - bx).toFixed(1)}" height="${Math.max(0, by - padT).toFixed(1)}" fill="#fef2f2" opacity="0.65" />`;
      svg += `<rect x="${padL}" y="${by.toFixed(1)}" width="${Math.max(0, bx - padL).toFixed(1)}" height="${Math.max(0, H - padB - by).toFixed(1)}" fill="#f0fdf4" opacity="0.65" />`;
    }

    for (let i = 0; i <= 4; i += 1) {
      const yv = (yMax * i) / 4;
      const y = sy(yv);
      svg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-width="1" />`;
      svg += `<text x="${padL - 7}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="10.5">${yv.toFixed(0)}%</text>`;
    }
    for (let i = 0; i <= 5; i += 1) {
      const xv = (xMax * i) / 5;
      const x = sx(xv);
      svg += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${H - padB}" stroke="#e2e8f0" stroke-width="1" />`;
      svg += `<text x="${x.toFixed(1)}" y="${H - padB + 15}" text-anchor="middle" fill="#64748b" font-size="10.5">${Math.round(xv)}日</text>`;
    }

    if (benchTd !== null && benchRatioPct !== null) {
      const bx = sx(benchTd);
      const by = sy(benchRatioPct);
      svg += `<line x1="${bx.toFixed(1)}" y1="${padT}" x2="${bx.toFixed(1)}" y2="${H - padB}" stroke="#475569" stroke-width="1.3" stroke-dasharray="4,4" opacity="0.75" />`;
      svg += `<line x1="${padL}" y1="${by.toFixed(1)}" x2="${W - padR}" y2="${by.toFixed(1)}" stroke="#475569" stroke-width="1.3" stroke-dasharray="4,4" opacity="0.75" />`;
      svg += `<text x="${bx.toFixed(1)}" y="${padT - 7}" text-anchor="middle" fill="#334155" font-size="10" font-weight="700">全公司 ${Math.round(benchTd)}日</text>`;
      svg += `<text x="${W - padR - 4}" y="${Math.max(padT + 26, by - 5).toFixed(1)}" text-anchor="end" fill="#334155" font-size="10" font-weight="700">全公司 ${benchRatioPct.toFixed(1)}%</text>`;
    }

    svg += `<text x="${W - padR - 6}" y="${padT + 13}" text-anchor="end" fill="#b42318" font-size="9.5" font-weight="600" opacity="0.78">慢週轉＋高死貨（優先清貨）</text>`;
    svg += `<text x="${padL + 6}" y="${padT + 13}" text-anchor="start" fill="#b45309" font-size="9.5" font-weight="600" opacity="0.78">快週轉＋高死貨（清尾貨）</text>`;
    svg += `<text x="${W - padR - 6}" y="${H - padB - 6}" text-anchor="end" fill="#b45309" font-size="9.5" font-weight="600" opacity="0.78">慢週轉＋低死貨（存貨過多）</text>`;
    svg += `<text x="${padL + 6}" y="${H - padB - 6}" text-anchor="start" fill="#15803d" font-size="9.5" font-weight="600" opacity="0.78">健康模範區</text>`;

    // 軌跡連線（由舊期連到最新期）
    if (pts.length > 1) {
      const pathPts = pts.map((pt) => `${sx(pt.turnday).toFixed(1)},${sy(pt.ratioPct).toFixed(1)}`).join(' ');
      svg += `<polyline fill="none" stroke="${COLOR_SELF}" stroke-width="1.6" stroke-dasharray="3,3" opacity="0.6" points="${pathPts}" />`;
    }

    // 畫點（最新一期放大並實色突出）
    pts.forEach((pt, idx) => {
      const isLast = idx === pts.length - 1;
      const cx = sx(pt.turnday);
      const cy = sy(pt.ratioPct);
      const r = isLast ? 13 : 6 + idx * 0.6;
      const opacity = isLast ? 0.28 : 0.14 + idx * 0.02;
      svg += `<g class="dash-diag-hit" data-dash-bubble-idx="${idx}">`;
      svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${COLOR_SELF}" fill-opacity="${opacity.toFixed(2)}" stroke="${COLOR_SELF}" stroke-width="${isLast ? 2.2 : 1.3}" />`;
      svg += '</g>';
    });

    const latest = pts[pts.length - 1];
    const lcx = sx(latest.turnday);
    const lcy = sy(latest.ratioPct);
    const lblY = lcy - 17 >= padT + 14 ? lcy - 17 : lcy + 23;
    svg += `<text x="${lcx.toFixed(1)}" y="${lblY.toFixed(1)}" text-anchor="middle" fill="#0f172a" font-size="10.5" font-weight="700" paint-order="stroke" stroke="#ffffff" stroke-width="3" style="pointer-events:none">最新 ${p.escapeHtml(dashDate(latest.date))}</text>`;

    svg += `<text x="${(padL + plotW / 2).toFixed(1)}" y="${H - 5}" text-anchor="middle" fill="#475569" font-size="11">Shop Turnday (90D COGS，週轉日數 · 愈左愈快)</text>`;
    svg += `<text x="12" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" fill="#475569" font-size="11" transform="rotate(-90 12 ${(padT + plotH / 2).toFixed(1)})">不良存貨佔比 (%)</text>`;
    svg += '</svg>';

    wrap.innerHTML = svg;
    if (legend) {
      legend.innerHTML = `<span class="dash-legend-item"><i class="dash-line dash-line--self"></i>本店最新期（${p.escapeHtml(dashDate(latest.date))}）</span>`
        + (pts.length > 1 ? `<span class="dash-legend-item"><i class="dash-line dash-line--company"></i>過往期數軌跡（最近 ${pts.length} 期）</span>` : '');
    }
    if (noteEl) {
      const posDesc = benchTd !== null && benchRatioPct !== null
        ? (latest.turnday >= benchTd && latest.ratioPct >= benchRatioPct
          ? '目前位於<b>右上角（慢週轉＋高死貨）</b>，建議優先清減零銷售 SKU 及滯銷貨品。'
          : latest.turnday < benchTd && latest.ratioPct < benchRatioPct
            ? '目前位於<b>左下角（健康模範區）</b>，週轉與死貨控制均優於全公司基準。'
            : latest.turnday >= benchTd
              ? '目前位於<b>右下角（慢週轉＋低死貨）</b>，貨賣得出但庫存較厚，宜留意補貨節奏。'
              : '目前位於<b>左上角（快週轉＋高死貨）</b>，整體流轉快但尾貨偏多，宜集中清理零銷售 SKU。')
        : '點或懸停圓點可查看各期週轉日數及佔比。';
      noteEl.innerHTML = `💡 <b>怎麼看：</b><b>愈靠左下愈健康</b>（愈左＝賣得愈快、愈低＝死貨愈少）；虛線＝全公司平均，最大圓點＝最新一期。${posDesc} <a href="#dash_bubble_guide" class="dash-note-jump">📖 查看頁底圖解說明 ↓</a>`;
    }

    wrap.querySelectorAll('[data-dash-bubble-idx]').forEach((el) => {
      const pt = pts[Number(el.dataset.dashBubbleIdx)];
      el.addEventListener('mousemove', (e) => {
        showDiagTip(
          e,
          `<div class="dash-tip-title">${p.escapeHtml(pt.date)}（${p.escapeHtml(kindLabel(pt.kind))}）</div>`
            + `<div>週轉日數（Turnday）：<b>${Math.round(pt.turnday)} 日</b></div>`
            + `<div>不良存貨佔比：<b>${pt.ratioPct.toFixed(2)}%</b>（${fmtCompactMoney(pt.excess0)}）</div>`
            + `<div>過量慢銷（&gt;2×月銷）：<b>${fmtCompactMoney(pt.excessOver2)}</b></div>`
            + `<div>全店存貨值（SOH）：<b>${fmtCompactMoney(pt.soh)}</b></div>`,
        );
      });
      el.addEventListener('mouseleave', hideDiagTip);
    });
  }

  /** 本店存貨 3 層健康結構：顯示本店最近 6 期 ＋（佔比模式下）全公司加權平均對比 */
  function renderStoreHealth() {
    const wrap = $('dash_health_wrap');
    const legend = $('dash_health_legend');
    if (!wrap || !lastStockState) return;
    const rows = (lastStockState.rows || []).slice(-6).reverse();
    const kpi = lastStockState.kpi || {};
    const isPct = healthMode === 'pct';

    const entries = [];
    if (isPct && num(kpi.company_ratio) !== null && num(kpi.company_over2_ratio) !== null) {
      const zeroR = Math.max(0, num(kpi.company_ratio));
      const over2R = Math.max(0, num(kpi.company_over2_ratio));
      const healthyR = Math.max(0, 1 - zeroR - over2R);
      const totalR = Math.max(1, zeroR + over2R);
      entries.push({
        label: '全公司平均',
        isCompany: true,
        total: totalR,
        healthy: healthyR,
        over2: over2R,
        zero: zeroR,
      });
    }

    rows.forEach((r) => {
      const soh = num(r.shop_stock_value_cm);
      if (soh === null || soh <= 0) return;
      const zero = Math.max(0, num(r.excess_value_0sale) ?? 0);
      const over2 = Math.max(0, num(r.excess_value_over2) ?? 0);
      const healthy = Math.max(0, soh - zero - over2);
      entries.push({
        label: dashDate(r.report_date),
        fullDate: String(r.report_date || '').slice(0, 10),
        isCompany: false,
        total: Math.max(soh, zero + over2),
        healthy,
        over2,
        zero,
      });
    });

    if (!entries.length) {
      wrap.innerHTML = '<div class="ct-empty">本店暫無存貨健康結構數據。</div>';
      if (legend) legend.innerHTML = '';
      return;
    }

    const W = 540;
    const rowH = 29;
    const padL = 86;
    const padR = 76;
    const padT = 10;
    const padB = 14;
    const H = padT + entries.length * rowH + padB;
    const plotW = W - padL - padR;
    const maxTot = Math.max(1, ...entries.map((e) => e.total));
    const segDefs = [
      { key: 'healthy', label: '健康存貨', color: '#1e8449' },
      { key: 'over2', label: '過量慢銷 (>2×月銷)', color: '#d97706' },
      { key: 'zero', label: '90日0銷售死貨', color: '#b42318' },
    ];

    let svg = `<svg class="dash-diag-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="本店存貨 3 層健康結構">`;
    entries.forEach((r, i) => {
      const y = padT + i * rowH + 5;
      const denom = isPct ? r.total : maxTot;
      let x = padL;
      svg += `<g class="dash-diag-hit" data-dash-hl-idx="${i}">`;
      svg += `<text x="${padL - 8}" y="${y + 13}" text-anchor="end" fill="${r.isCompany ? '#475569' : '#1e293b'}" font-size="11.5" font-weight="${r.isCompany ? '700' : '600'}">${p.escapeHtml(r.label)}</text>`;
      segDefs.forEach((seg) => {
        const val = r[seg.key] || 0;
        if (val <= 0) return;
        const w = (val / denom) * plotW;
        svg += `<rect x="${x.toFixed(1)}" y="${y}" width="${Math.max(1.2, w).toFixed(1)}" height="18" fill="${seg.color}" fill-opacity="${r.isCompany ? '0.58' : '0.86'}" />`;
        x += w;
      });
      const warnPct = r.total > 0 ? ((r.over2 + r.zero) / r.total) * 100 : 0;
      const endLbl = isPct ? `異常 ${warnPct.toFixed(1)}%` : fmtCompactMoney(r.total);
      svg += `<text x="${(x + 7).toFixed(1)}" y="${y + 13}" fill="${isPct && warnPct >= 30 ? '#b42318' : '#475569'}" font-size="11" font-weight="600">${p.escapeHtml(endLbl)}</text>`;
      svg += '</g>';
    });
    svg += '</svg>';

    wrap.innerHTML = svg;
    if (legend) {
      legend.innerHTML = segDefs.map((s) => `<span class="dash-legend-item"><i style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${s.color}"></i>${s.label}</span>`).join('');
    }
    wrap.querySelectorAll('[data-dash-hl-idx]').forEach((el) => {
      const r = entries[Number(el.dataset.dashHlIdx)];
      const pct = (v) => (r.total > 0 ? `${((v / r.total) * 100).toFixed(1)}%` : '0%');
      el.addEventListener('mousemove', (e) => {
        showDiagTip(
          e,
          r.isCompany
            ? `<div class="dash-tip-title">全公司加權平均佔比</div>`
              + `<div>🟢 健康存貨：<b>${pct(r.healthy)}</b></div>`
              + `<div>🟠 過量慢銷：<b>${pct(r.over2)}</b></div>`
              + `<div>🔴 90日0銷售：<b>${pct(r.zero)}</b></div>`
            : `<div class="dash-tip-title">${p.escapeHtml(r.fullDate || r.label)}（本店存貨 ${fmtCompactMoney(r.total)}）</div>`
              + `<div>🟢 健康存貨：<b>${fmtCompactMoney(r.healthy)}</b>（${pct(r.healthy)}）</div>`
              + `<div>🟠 過量慢銷：<b>${fmtCompactMoney(r.over2)}</b>（${pct(r.over2)}）</div>`
              + `<div>🔴 90日0銷售：<b>${fmtCompactMoney(r.zero)}</b>（${pct(r.zero)}）</div>`,
        );
      });
      el.addEventListener('mouseleave', hideDiagTip);
    });
  }

  /* ---------- 載入 ---------- */

  function renderVerdictAndTabBadge(data, lastRow) {
    const kpi = (data && data.kpi) || {};
    const ratio = firstNum([kpi.ratio, kpi.latest_ratio, lastRow && lastRow.ratio]);
    const compRatio = firstNum([kpi.company_ratio, data && data.company_avg_ratio]);
    const td = firstNum([lastRow && lastRow.shop_turnday, kpi.shop_turnday]);
    const compTd = firstNum([kpi.company_shop_turnday, kpi.company_turnday]);

    const tabBadge = $('tab_badge_stock');
    if (tabBadge && ratio !== null) {
      tabBadge.textContent = fmtRatio(ratio);
      if (compRatio !== null) {
        tabBadge.className = ratio <= compRatio
          ? 'ptab-badge ptab-badge--ok'
          : 'ptab-badge ptab-badge--warn';
      }
    }

    const verdict = $('dash_verdict');
    if (!verdict) return;
    if (ratio === null) {
      verdict.hidden = true;
      return;
    }
    let text = '';
    let cls = 'dash-verdict';
    if (td !== null && td > 0 && compTd !== null && compRatio !== null) {
      const fastTurn = td < compTd;
      const lowDead = ratio < compRatio;
      if (fastTurn && lowDead) {
        text = '健康模範區（週轉快・死貨少）';
        cls += ' dash-verdict--good';
      } else if (!fastTurn && !lowDead) {
        text = '優先清貨區（慢週轉・高死貨）';
        cls += ' dash-verdict--bad';
      } else if (fastTurn) {
        text = '快週轉＋高死貨（優先清零銷售尾貨）';
        cls += ' dash-verdict--warn';
      } else {
        text = '慢週轉＋低死貨（留意庫存量與 Safety）';
        cls += ' dash-verdict--warn';
      }
    } else if (compRatio !== null) {
      if (ratio <= compRatio) {
        text = `不良佔比 ${fmtRatio(ratio)} · 優於全公司平均（${fmtRatio(compRatio)}）`;
        cls += ' dash-verdict--good';
      } else {
        text = `不良佔比 ${fmtRatio(ratio)} · 高於全公司平均（${fmtRatio(compRatio)}）`;
        cls += ' dash-verdict--warn';
      }
    } else {
      text = `最新不良存貨佔比 ${fmtRatio(ratio)}`;
    }
    verdict.textContent = text;
    verdict.className = cls;
    verdict.hidden = false;
  }

  async function load(site) {
    if (loading) return;
    loading = true;
    clearError();
    try {
      const data = (await p.api('/api/portal/stock/summary')) || {};
      const rows = sortedRows(data.series);
      const companyRows = sortedRows(data.company_series);
      const lastRow = rows.length ? rows[rows.length - 1] : null;
      renderSiteInfo(site, lastRow);

      if (!rows.length) {
        renderEmpty('本週未收到此店數據',
          data.has_data === false
            ? 'RP Team 尚未在 I14「By Shop」報表見到你的店舖，因此暫時沒有存貨數據。下週報表上載後會自動顯示；如有疑問請聯絡 RP Team。'
            : '系統暫時沒有你店舖的存貨數據，下週報表上載後會自動顯示。');
        return;
      }

      showSections();
      renderKpi(data, rows);
      lastStockState = {
        rows,
        companyRows,
        companyAvg: firstNum([data.company_avg_ratio]),
        kpi: data.kpi || {},
      };
      renderCurrentChart();
      renderStoreBubble();
      renderStoreHealth();
      renderVerdictAndTabBadge(data, lastRow);
      if (data.has_data === false) {
        showError('最新一期報表未見到你的店舖（圖表顯示的是之前期數）。', 'warning');
      }
    } catch (err) {
      if (err && err.status === 401) return; // portalApi 已導向登入
      showError(err && err.message ? err.message : '載入失敗');
      const kpi = $('dash_kpi');
      if (kpi) kpi.innerHTML = '<div class="dash-kpi"><div class="dash-kpi-value">—</div><div class="dash-kpi-label">未能載入數據</div><div class="dash-kpi-sub">可切換分頁或重新載入頁面再試</div></div>';
      const chart = $('dash_chart');
      if (chart) chart.innerHTML = '<div class="ct-empty">未能載入走勢圖，請重新載入頁面。</div>';
    } finally {
      loading = false;
    }
  }

  /* ---------- 啟動 ---------- */

  const standalone = !$('panel_stock');
  // 合併頁的登出由 zero-sales.js 綁定；避免同一下點按觸發兩次
  const logout = $('logout_link');
  if (logout && standalone) logout.addEventListener('click', (e) => { e.preventDefault(); p.logout(); });

  const metricSwitch = $('dash_chart_metric');
  if (metricSwitch) {
    metricSwitch.addEventListener('click', (e) => {
      const btn = e.target instanceof Element ? e.target.closest('[data-dash-metric]') : null;
      if (!btn) return;
      const next = btn.dataset.dashMetric === 'd_item' ? 'd_item' : 'ratio';
      if (next === chartMetric) return;
      chartMetric = next;
      metricSwitch.querySelectorAll('[data-dash-metric]').forEach((b) => {
        const active = b.dataset.dashMetric === next;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      renderCurrentChart();
    });
  }

  const healthModeSwitch = $('dash_health_mode');
  if (healthModeSwitch) {
    healthModeSwitch.addEventListener('click', (e) => {
      const btn = e.target instanceof Element ? e.target.closest('[data-dash-health-mode]') : null;
      if (!btn) return;
      const next = btn.dataset.dashHealthMode === 'amount' ? 'amount' : 'pct';
      if (next === healthMode) return;
      healthMode = next;
      healthModeSwitch.querySelectorAll('[data-dash-health-mode]').forEach((b) => {
        const active = b.dataset.dashHealthMode === next;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      renderStoreHealth();
    });
  }

  let started = false;
  let starting = null;

  /**
   * 首次載入（合併頁由 portal-tabs.js 在切到「存貨走勢」時呼叫，確保面板已可見、
   * 圖表量得到闊度）。重複呼叫不會重複請求。
   */
  async function start() {
    if (started) return;
    if (starting) return starting;
    starting = (async () => {
      let site;
      try {
        site = await p.ensureStoreSite();
      } catch {
        return; // 由現有 gate / 角色導向處理
      }
      currentSite = site;
      // 合併頁的分頁籤會自己管副標題，避免兩個 script 互相覆蓋
      if (standalone && $('store_header')) $('store_header').textContent = `存貨走勢 — ${site}`;
      await load(site);
      started = true;
    })();
    try {
      await starting;
    } finally {
      starting = null;
    }
  }

  /* ---------- 匯出 Excel（只含本店數字 + 全公司加權平均） ---------- */

  async function downloadStockExport() {
    const btn = $('btn_stock_export');
    const box = $('dash_export_result');
    if (btn) { btn.disabled = true; btn.textContent = '匯出中…'; }
    if (box) box.textContent = '';
    try {
      // 後端以登入 session 限定 site_code，唔會漏到其他店嘅數字
      const res = await fetch('/api/portal/stock/summary/export', { credentials: 'same-origin' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || '匯出失敗');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const match = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '');
      a.href = url;
      a.download = match ? match[1] : 'Stock_Trend.xlsx';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      if (box) box.textContent = '已匯出本店嘅不良存貨走勢（只含比率同全公司加權平均，唔含金額數字）。';
    } catch (err) {
      if (box) box.textContent = err && err.message ? err.message : '匯出失敗';
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '匯出 Excel'; }
    }
  }

  /* ---------- 圖表放大／匯出（PDF／SVG／JPG／PNG） ---------- */

  if (globalThis.ChartZoom && $('dash_chart_export')) {
    globalThis.ChartZoom.mount('dash_chart_export', {
      target: () => $('dash_chart_card'),
      dialogLabel: '每週不良存貨佔比',
    });
  }

  if (globalThis.ChartExport && $('dash_chart_export')) {
    globalThis.ChartExport.mount('dash_chart_export', {
      target: () => $('dash_chart'),
      title: '每週不良存貨佔比',
      subtitle: () => {
        const period = $('dash_chart_period')?.textContent || '';
        return [currentSite, period].filter(Boolean).join(' · ');
      },
      filename: () => `NDRF_存貨走勢_${currentSite || '本店'}`,
      dataTable: true,
    });
  }

  document.addEventListener('portal:tab', (e) => {
    const tab = e && e.detail ? e.detail.tab : '';
    if (tab !== 'stock') return;
    // 首次 → 完整載入；之後每次切回來都重新抓一次，確保看到最新一期（無需手動按鈕）
    if (started) load(currentSite);
    else start();
  });

  // 獨立頁（沒有分頁籤）或面板本來就可見時立即載入；否則等分頁籤通知。
  const panel = $('panel_stock');
  if (standalone || !panel || !panel.hidden) start();

  // 匯出 Excel（本店走勢）
  const exportBtn = $('btn_stock_export');
  if (exportBtn) exportBtn.addEventListener('click', downloadStockExport);
})();
