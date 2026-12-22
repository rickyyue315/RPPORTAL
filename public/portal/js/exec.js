/* S27 Executive Portal — Read-only Dashboard (CSP-safe, no inline handlers) */
(() => {
  const $ = (id) => document.getElementById(id);

  let csrfToken = '';
  let state = {
    actor: null,
    overview: null,
    // 總覽是否已成功渲染；渲染中途出錯時保持 false，切換分頁會自動重試
    overviewRendered: false,
    selectedDate: '',
    trendMetric: 'gmroi',
    trendGmroiDim: 'company',
    trendGmroiPick: '__TOP5__',
    trendScopeKey: '',
    hiddenTrendSeries: new Set(),
    bubbleDim: 'cate',
    dumbbellDim: 'cate',
    dumbbellSort: 'gap',
    healthDim: 'cate',
    healthMode: 'amount',
    selectedCate: '',
    sstMode: 'adj',
    skuPage: 1,
    skuPageSize: 50,
    skuTotal: 0,
    skuRows: [],
    skuSortKey: 'stock',
    skuSortDir: 'desc',
    stockLoaded: false,
    stockLoading: false,
    stockSummary: null,
    stockWeek: null,
    stockBubbleMode: 'om',
    stockBubbleOm: '',
    stockHealthDim: 'om',
    stockHealthMode: 'amount',
    stockTrendMetric: 'ratio',
    stockTrendMonths: 12,
    zsReplyLoaded: false,
    zsReplyLoading: false,
    zsReplyData: null,
    zsReplyView: 'sku',
    zsReplyRange: 'all',
    zsReplySource: 'all',
    zsReplyBuyer: '',
    zsReplySkuStatus: '',
    zsReplyPriceBand: '',
    zsReplyReason: '',
    zsReplyQ: '',
    zsReplySort: 'count',
    zsReplyExpandedSku: null,
    zsReplyDetailCache: new Map(),
    tableSort: {
      brand: { key: 'annSales', dir: 'desc' },
      buyer: { key: 'sales12m', dir: 'desc' },
      mch2: { key: 'cutCount', dir: 'desc' },
      sst: { key: null, dir: 'desc' },
      overlap: { key: null, dir: 'desc' },
      retention: { key: null, dir: 'desc' },
      alerts: { key: null, dir: 'desc' },
    },
  };

  function sortRows(rows, tblName, totalPred) {
    const cfg = state.tableSort[tblName];
    if (!cfg || !cfg.key) return rows;
    const normals = [];
    const totals = [];
    rows.forEach((r) => (totalPred && totalPred(r) ? totals.push(r) : normals.push(r)));
    const key = cfg.key;
    const mul = cfg.dir === 'asc' ? 1 : -1;
    normals.sort((a, b) => {
      const va = a[key];
      const vb = b[key];
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * mul;
      return String(va).localeCompare(String(vb), 'zh-Hant', { numeric: true }) * mul;
    });
    return [...normals, ...totals];
  }

  function updateSortHeaders(tblName, activeKey, activeDir) {
    document.querySelectorAll(`th[data-sort-tbl="${tblName}"]`).forEach((th) => {
      th.classList.remove('sort-asc', 'sort-desc');
      if (th.dataset.sortKey === activeKey) {
        th.classList.add(activeDir === 'asc' ? 'sort-asc' : 'sort-desc');
      }
    });
  }

  async function ensureCsrf() {
    if (csrfToken) return csrfToken;
    try {
      const d = await fetch('/api/csrf', { credentials: 'same-origin' }).then((r) => r.json());
      csrfToken = d?.token || '';
    } catch {
      csrfToken = '';
    }
    return csrfToken;
  }

  async function apiFetch(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (opts.body && !(opts.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
    }
    if (opts.method && !['GET', 'HEAD', 'OPTIONS'].includes(opts.method.toUpperCase())) {
      headers['X-CSRF-Token'] = await ensureCsrf();
    }
    const res = await fetch(url, { ...opts, headers, credentials: 'same-origin' });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err = new Error(data?.error || `請求失敗 (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  const fmtInt = (v) => (v == null ? '—' : Math.round(Number(v)).toLocaleString('en-US'));
  const fmtPct = (v, d = 1) => (v == null ? '—' : `${(Number(v) * 100).toFixed(d)}%`);
  const fmtM = (v, d = 1) => {
    if (v == null) return '—';
    const n = Number(v);
    if (Math.abs(n) >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
    if (Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(d)}M`;
    if (Math.abs(n) >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
    return `$${Math.round(n).toLocaleString('en-US')}`;
  };
  const fmtGmroi = (v) => (v == null ? '—' : `${Number(v).toFixed(2)}×`);
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function gmroiBadge(val) {
    if (val == null) return '<span class="badge b-muted">—</span>';
    const n = Number(val);
    if (n >= 2.5) return `<span class="badge b-success num">${fmtGmroi(n)}</span>`;
    if (n >= 1.5) return `<span class="badge b-brand num">${fmtGmroi(n)}</span>`;
    if (n >= 1.0) return `<span class="badge b-warning num">${fmtGmroi(n)}</span>`;
    return `<span class="badge b-danger num">${fmtGmroi(n)}</span>`;
  }

  function probBadge(lv) {
    if (lv === 'P1 嚴重') return '<span class="badge b-danger">P1 嚴重</span>';
    if (lv === 'P2 優先') return '<span class="badge b-warning">P2 優先</span>';
    if (lv === 'P3 監察') return '<span class="badge b-brand">P3 監察</span>';
    if (lv === '正常') return '<span class="badge b-success">正常</span>';
    return `<span class="badge b-muted">${esc(lv || '—')}</span>`;
  }

  function deltaBadge(curr, prev, { lowerIsBetter = false, format = 'int' } = {}) {
    if (prev == null || curr == null) return '<span class="delta flat">首期基準</span>';
    const diff = Number(curr) - Number(prev);
    if (Math.abs(diff) < 1e-6) return '<span class="delta flat">持平</span>';
    const isGood = lowerIsBetter ? diff < 0 : diff > 0;
    const arrow = diff > 0 ? '▲' : '▼';
    let txt = '';
    if (format === 'gmroi') txt = `${arrow} ${Math.abs(diff).toFixed(2)}×`;
    else if (format === 'money') txt = `${arrow} ${fmtM(Math.abs(diff))}`;
    else txt = `${arrow} ${fmtInt(Math.abs(diff))}`;
    return `<span class="delta ${isGood ? 'good' : 'bad'}">${txt}</span>`;
  }

  const BUYER_GMROI_TABS = new Set(['overview', 'assortment', 'problems', 'drilldown', 'methodology']);
  const GMROI_TAB_SHORT_LABELS = {
    overview: '總覽與每週趨勢',
    assortment: '品類結構與理想 SKU',
    problems: '問題診斷與採購警示',
    drilldown: 'Brand 與 SKU 明細',
    methodology: '口徑與規則說明',
  };

  function isBuyerActor(actor) {
    if (!actor) return false;
    if (typeof actor.isBuyerView === 'boolean') return actor.isBuyerView;
    return actor.kind === 'exec' && /^buyer/i.test(String(actor.username || '').trim());
  }

  function closeGmroiMenu() {
    const menu = $('gmroi_dropdown_menu');
    const btn = $('btn_gmroi_menu');
    if (menu) menu.classList.add('hidden');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function toggleGmroiMenu() {
    const menu = $('gmroi_dropdown_menu');
    const btn = $('btn_gmroi_menu');
    if (!menu || !btn) return;
    const willOpen = menu.classList.contains('hidden');
    if (!willOpen) {
      closeGmroiMenu();
      return;
    }
    const headerInner = btn.closest('.exec-header-inner');
    if (headerInner) {
      const btnRect = btn.getBoundingClientRect();
      const boxRect = headerInner.getBoundingClientRect();
      const left = Math.max(12, Math.min(btnRect.left - boxRect.left, boxRect.width - 230));
      menu.style.left = `${Math.round(left)}px`;
    }
    menu.classList.remove('hidden');
    btn.setAttribute('aria-expanded', 'true');
  }

  function applyActorRoleLayout(actor) {
    const buyerMode = isBuyerActor(actor);
    closeGmroiMenu();
    const tabsEl = $('main_tabs');
    if (tabsEl) {
      tabsEl.querySelectorAll('.nav-tab[data-tab]').forEach((btn) => {
        const tabId = btn.dataset.tab || '';
        const hide = buyerMode && BUYER_GMROI_TABS.has(tabId);
        btn.classList.toggle('hidden', hide);
      });
      const gmroiBtn = $('btn_gmroi_menu');
      if (gmroiBtn) gmroiBtn.classList.toggle('hidden', !buyerMode);

      // Buyer 帳號排列：零銷售店舖回覆 → 店舖存貨與呆貨 → GMROI（摺疊選單）
      const zsBtn = tabsEl.querySelector('.nav-tab[data-tab="zs-replies"]');
      const stockBtn = tabsEl.querySelector('.nav-tab[data-tab="stock"]');
      if (zsBtn && stockBtn) {
        if (buyerMode) {
          tabsEl.insertBefore(zsBtn, tabsEl.firstChild);
          tabsEl.insertBefore(stockBtn, zsBtn.nextSibling);
          if (gmroiBtn) tabsEl.insertBefore(gmroiBtn, stockBtn.nextSibling);
        } else {
          tabsEl.appendChild(stockBtn);
          tabsEl.appendChild(zsBtn);
          if (gmroiBtn) tabsEl.appendChild(gmroiBtn);
        }
      }
    }
    $('week_picker_wrap')?.classList.toggle('hidden', buyerMode);
    if ($('exec_scope_badge')) $('exec_scope_badge').textContent = buyerMode ? 'ZS' : 'S27';
    if ($('exec_header_title')) {
      $('exec_header_title').textContent = buyerMode
        ? '90 日零銷售店舖回覆與存貨專頁'
        : '全公司 SKU 組合與 GMROI 管理層儀表板';
    }
    if ($('exec_header_sub')) {
      // 兩個分支都必須有 meta_period_text：loadOverview() 會寫入報表期數，
      // 缺咗會喺 loadOverview 中途拋錯，令總覽所有圖表空白（Buyer 版面無反應）。
      $('exec_header_sub').innerHTML = buyerMode
        ? '<span>RP Connect · Buyer Portal</span><span>·</span><span>唯讀檢視</span><span>·</span><span id="meta_period_text">載入中…</span>'
        : '<span>RP Connect · Executive Portal</span><span>·</span><span id="meta_period_text">載入中…</span><span>·</span><span>僅計 1 字頭 Retail Buyer</span>';
    }
  }

  function switchTab(tabId) {
    closeGmroiMenu();
    const buyerMode = isBuyerActor(state.actor);
    const isGmroiTab = BUYER_GMROI_TABS.has(tabId);

    document.querySelectorAll('#main_tabs .nav-tab[data-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tabId);
    });
    document.querySelectorAll('.tab-panel').forEach((p) => {
      p.classList.toggle('active', p.id === `panel-${tabId}`);
    });

    if (buyerMode) {
      const gmroiBtn = $('btn_gmroi_menu');
      const gmroiLabel = $('gmroi_menu_label');
      if (gmroiBtn) gmroiBtn.classList.toggle('active', isGmroiTab);
      if (gmroiLabel) {
        gmroiLabel.textContent = isGmroiTab ? `GMROI · ${GMROI_TAB_SHORT_LABELS[tabId] || ''}` : 'GMROI';
      }
      document.querySelectorAll('#gmroi_dropdown_menu .gmroi-dd-item').forEach((item) => {
        item.classList.toggle('active', item.dataset.gmroiTab === tabId);
      });
      $('week_picker_wrap')?.classList.toggle('hidden', !isGmroiTab);
      if (isGmroiTab && !state.overviewRendered) {
        void loadOverview();
      }
    }

    if (tabId === 'stock') {
      void ensureExecStockLoaded();
    } else if (tabId === 'zs-replies') {
      void ensureExecZsRepliesLoaded();
    }
  }

  function showLoginView(errMsg = '') {
    $('exec_login_view').classList.remove('hidden');
    $('exec_app_view').classList.add('hidden');
    const errEl = $('exec_login_error');
    if (errMsg) {
      errEl.textContent = errMsg;
      errEl.classList.remove('hidden');
    } else {
      errEl.classList.add('hidden');
    }
  }

  function showAppView(actor) {
    state.actor = actor;
    $('exec_login_view').classList.add('hidden');
    $('exec_app_view').classList.remove('hidden');
    $('actor_label').textContent =
      actor.kind === 'admin' ? `${actor.displayName}` : `${actor.username} · ${actor.displayName}（唯讀）`;
    applyActorRoleLayout(actor);
  }

  async function loadInitialPortalData(dateFromUrl = '') {
    if (isBuyerActor(state.actor)) {
      $('empty_state')?.classList.add('hidden');
      $('dashboard_content')?.classList.remove('hidden');
      $('hist_banner')?.classList.add('hidden');
      switchTab('zs-replies');
      return;
    }
    switchTab('overview');
    await loadOverview(dateFromUrl);
  }

  async function loadOverview(dateParam = '') {
    const qs = dateParam ? `?date=${encodeURIComponent(dateParam)}` : '';
    state.overviewRendered = false;
    const data = await apiFetch(`/api/portal/exec/s27/overview${qs}`);
    state.overview = data;

    if (!data.selected || !data.summary) {
      $('empty_state').classList.remove('hidden');
      $('dashboard_content').classList.add('hidden');
      $('week_selector').innerHTML = '<option value="">尚無期數</option>';
      if ($('meta_period_text')) $('meta_period_text').textContent = '尚未上載報表';
      return;
    }

    $('empty_state').classList.add('hidden');
    $('dashboard_content').classList.remove('hidden');
    state.selectedDate = data.selected.report_date;

    const latestDate = data.batches[0]?.report_date;
    $('week_selector').innerHTML = data.batches
      .map((b, i) => {
        const tag = i === 0 ? '最新' : b.has_details ? '歷史·含明細' : '歷史·僅彙總';
        return `<option value="${esc(b.report_date)}" ${b.report_date === state.selectedDate ? 'selected' : ''}>${esc(b.report_date)}（${tag}）</option>`;
      })
      .join('');

    const isLatest = state.selectedDate === latestDate;
    $('hist_banner').classList.toggle('hidden', isLatest);
    $('hist_date_label').textContent = state.selectedDate;

    const pText = data.selected.period_label
      ? `滾動 12M：${data.selected.period_label}${data.selected.recent_3m_label ? `（近 3M：${data.selected.recent_3m_label}）` : ''}`
      : `報表基準日：${data.selected.report_date}`;
    if ($('meta_period_text')) $('meta_period_text').textContent = pText;
    $('sku_period_badge').textContent = state.selectedDate;

    populateCateDropdown(data.summary.cates || []);
    populateBuyerAndAdjSstDropdowns(data.summary.buyers || [], data.summary.adjSst || []);
    renderOverviewPanels();
    state.overviewRendered = true;
    state.skuPage = 1;
    await Promise.all([loadSkus(), loadGmroiAttribution({ preset: '1m' })]);
  }

  function populateCateDropdown(cates) {
    const sel = $('sku_cate_filter');
    const attrSel = $('attr_cate_filter');
    const prev = sel.value;
    const attrPrev = attrSel ? attrSel.value : '';
    const opts = ['<option value="">全部 Cate (MCH1)</option>'];
    cates
      .filter((c) => c.mch1 !== '總計')
      .forEach((c) => {
        opts.push(`<option value="${esc(c.mch1)}">${esc(c.mch1)}</option>`);
      });
    sel.innerHTML = opts.join('');
    if (prev) sel.value = prev;
    if (attrSel) {
      attrSel.innerHTML = ['<option value="">全部 Cate</option>', ...opts.slice(1)].join('');
      if (attrPrev) attrSel.value = attrPrev;
    }
  }

  function populateBuyerAndAdjSstDropdowns(buyers, adjSst) {
    const bSel = $('sku_buyer_filter');
    const attrBSel = $('attr_buyer_filter');
    const bPrev = bSel.value;
    const attrBPrev = attrBSel ? attrBSel.value : '';
    const bOpts = buyers.map((b) => `<option value="${esc(b.buyer)}">${esc(b.buyer)}</option>`);
    bSel.innerHTML = ['<option value="">全部 Buyer</option>', ...bOpts].join('');
    if (bPrev) bSel.value = bPrev;
    if (attrBSel) {
      attrBSel.innerHTML = ['<option value="">全部 Buyer</option>', ...bOpts].join('');
      if (attrBPrev) attrBSel.value = attrBPrev;
    }

    const sSel = $('sku_adjsst_filter');
    const attrSSel = $('attr_adjsst_filter');
    const sPrev = sSel.value;
    const attrSPrev = attrSSel ? attrSSel.value : '';
    const sOpts = adjSst.map((s) => `<option value="${esc(s.adjSst)}">${esc(s.adjSst)}</option>`);
    sSel.innerHTML = ['<option value="">全部 Adj. SST</option>', ...sOpts].join('');
    if (sPrev) sSel.value = sPrev;
    if (attrSSel) {
      attrSSel.innerHTML = ['<option value="">全部 Adj. SST</option>', ...sOpts].join('');
      if (attrSPrev) attrSSel.value = attrSPrev;
    }
  }

  function renderOverviewPanels() {
    const { selected, previous, summary, trend } = state.overview;
    if (!selected || !summary) return;

    const catesNoTot = (summary.cates || []).filter((c) => c.mch1 !== '總計');
    $('tab_cate_count').textContent = `${catesNoTot.length} Cate`;
    $('tab_prob_count').textContent = fmtInt(selected.p1_count + selected.p2_count);
    $('tab_sku_count').textContent = fmtInt(selected.total_sku);

    renderKpis(selected, previous);
    renderTrendChart(trend || []);
    renderQuadrants(summary.quadrants || []);
    renderBubbleChart();
    renderDumbbellChart();
    renderParetoChart();
    renderStockHealthChart();
    renderRetentionTable(summary.retention || []);
    renderPlCompare(summary.plSummary || []);
    renderCateRanges(catesNoTot);
    renderMch2Table();
    renderSstTable(summary.sstSummary || [], summary.adjSst || []);
    renderBuyerTable();
    renderOverlapTable(summary.overlaps || []);
    renderProblems(summary.problems || []);
    renderAlerts(summary.alerts || []);
    renderQuality(summary.quality || []);
    renderBrandTable();
  }

  function renderKpis(s, prev) {
    const cutPct = s.active_sku > 0 ? ((s.cut_count / s.active_sku) * 100).toFixed(1) : '0.0';
    const probPct = s.stock_cost > 0 ? fmtPct(s.prob_stock / s.stock_cost) : '—';
    const cards = [
      {
        cls: '',
        label: '實質活躍 SKU',
        val: fmtInt(s.active_sku),
        delta: deltaBadge(s.active_sku, prev?.active_sku, { lowerIsBetter: true }),
        sub: `理想區間 ${fmtInt(s.ideal_min)}–${fmtInt(s.ideal_max)}`,
        extra: `按上限可精簡 <strong>${fmtInt(s.cut_count)}</strong> 個（${cutPct}%）`,
      },
      {
        cls: 'success',
        label: '全線 GMROI（含倉庫）',
        val: fmtGmroi(s.gmroi),
        delta: deltaBadge(s.gmroi, prev?.gmroi, { format: 'gmroi' }),
        sub: `對照：店舖 GMROI ${fmtGmroi(s.shop_gmroi)}`,
        extra: `全線存貨成本 <strong>${fmtM(s.stock_cost)}</strong>`,
      },
      {
        cls: '',
        label: '年化 Net Sales (12M)',
        val: fmtM(s.ann_sales),
        delta: deltaBadge(s.ann_sales, prev?.ann_sales, { format: 'money' }),
        sub: `年化 GP$ ${fmtM(s.ann_gp)}`,
        extra: `綜合毛利率 <strong>${fmtPct(s.gp_pct)}</strong>`,
      },
      {
        cls: 'danger',
        label: 'P1＋P2 問題存貨成本',
        val: fmtM(s.prob_stock),
        delta: deltaBadge(s.prob_stock, prev?.prob_stock, { lowerIsBetter: true, format: 'money' }),
        sub: `佔全線存貨 ${probPct}`,
        extra: `P1 嚴重 <strong>${fmtInt(s.p1_count)}</strong> · P2 優先 <strong>${fmtInt(s.p2_count)}</strong>`,
      },
      {
        cls: 'warning',
        label: '🟡 帶病主力 SKU',
        val: fmtInt(s.sick_core_count),
        delta: deltaBadge(s.sick_core_count, prev?.sick_core_count, { lowerIsBetter: true }),
        sub: '核心高銷但有毛利／周轉異常',
        extra: '保留但須優先介入救治',
      },
      {
        cls: 'danger',
        label: '🛑 長尾／停售在途單',
        val: `${fmtInt(s.po_alert_qty)} 件`,
        delta: deltaBadge(s.po_alert_qty, prev?.po_alert_qty, { lowerIsBetter: true }),
        sub: `涉及 ${fmtInt(s.po_alert_sku)} SKU`,
        extra: '須立即檢視截停或延後交貨',
      },
    ];

    $('kpi_grid').innerHTML = cards
      .map(
        (c) => `
      <div class="kpi-card ${c.cls}">
        <div class="kpi-label"><span>${c.label}</span>${c.delta}</div>
        <div class="kpi-value num">${c.val}</div>
        <div class="kpi-sub">${c.sub}</div>
        <div class="kpi-extra">${c.extra}</div>
      </div>`,
      )
      .join('');
  }

  function syncTrendSubbar() {
    const bar = $('trend_subbar');
    if (!bar) return;
    bar.classList.toggle('hidden', state.trendMetric !== 'gmroi');
    const pick = $('trend_gmroi_pick');
    if (state.trendMetric !== 'gmroi' || (state.trendGmroiDim !== 'buyer' && state.trendGmroiDim !== 'cate')) {
      pick.classList.add('hidden');
      return;
    }
    pick.classList.remove('hidden');
    const sum = state.overview?.summary;
    const prev = pick.value;
    if (state.trendGmroiDim === 'buyer') {
      const buyers = sum?.buyers || [];
      pick.innerHTML = [
        '<option value="__TOP5__">Top 5 銷售額 Buyer 對比</option>',
        ...buyers.map((b) => `<option value="${esc(b.buyer)}">${esc(b.buyer)} vs 全公司</option>`),
      ].join('');
    } else {
      const cates = (sum?.cates || []).filter((c) => c.mch1 !== '總計');
      pick.innerHTML = [
        '<option value="__TOP5__">Top 5 銷售額 Cate 對比</option>',
        ...cates.map((c) => `<option value="${esc(c.mch1)}">${esc(c.mch1)} vs 全公司</option>`),
      ].join('');
    }
    if (prev && [...pick.options].some((o) => o.value === prev)) {
      pick.value = prev;
      state.trendGmroiPick = prev;
    } else {
      pick.value = '__TOP5__';
      state.trendGmroiPick = '__TOP5__';
    }
  }

  function renderTrendChart(pts, opts) {
    const animate = opts?.animate !== false;
    syncTrendSubbar();
    if (!pts.length) {
      $('trend_chart_wrap').innerHTML = '<div class="muted text-center" style="padding:40px;">尚無趨勢數據</div>';
      $('trend_legend').innerHTML = '';
      return;
    }

    const scopeKey = `${state.trendMetric}|${state.trendGmroiDim}|${state.trendGmroiPick}`;
    if (state.trendScopeKey !== scopeKey) {
      state.trendScopeKey = scopeKey;
      state.hiddenTrendSeries = new Set();
    }

    const W = 680;
    const H = 230;
    const padL = 56;
    const padR = 54;
    const padT = 22;
    const padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const xAt = (i) => (pts.length === 1 ? padL + plotW / 2 : padL + (i / (pts.length - 1)) * plotW);

    const PALETTE = ['#0f5c9c', '#1e8449', '#d97706', '#7c3aed', '#b42318', '#0891b2'];
    let lines = [];
    let legendHtml = '';
    let fmtY = (v) => String(v);
    let isMultiGmroi = false;
    let legendBadge = '';

    if (state.trendMetric === 'gmroi') {
      fmtY = (v) => `${v.toFixed(2)}×`;
      const dim = state.trendGmroiDim;
      const sum = state.overview?.summary;

      if (dim === 'company') {
        lines = [{ label: '全線 GMROI（含倉庫）', fn: (p) => p.gmroi ?? null, color: '#0f5c9c', fmt: (v) => `${v.toFixed(2)}×` }];
        legendBadge = '<span class="badge b-success">↑ 愈高愈好（每 $1 存貨年賺毛利；&lt; 1.00× 代表未回本）</span>';
      } else if (dim === 'adjSst') {
        isMultiGmroi = true;
        const keys = (sum?.adjSst || []).map((a) => a.adjSst);
        const fallbackKeys = keys.length ? keys : Object.keys(pts[pts.length - 1]?.adjSstGmroi || {});
        lines = fallbackKeys.map((k, idx) => ({
          label: k,
          fn: (p) => p.adjSstGmroi?.[k] ?? null,
          color: PALETTE[idx % PALETTE.length],
          fmt: (v) => `${v.toFixed(2)}×`,
        }));
      } else if (dim === 'buyer') {
        isMultiGmroi = true;
        const pick = state.trendGmroiPick;
        if (pick && pick !== '__TOP5__') {
          lines = [
            { label: pick, fn: (p) => p.buyerGmroi?.[pick] ?? null, color: '#0f5c9c', fmt: (v) => `${v.toFixed(2)}×` },
            { label: '全公司平均', fn: (p) => p.gmroi ?? null, color: '#64748b', dashed: true, fmt: (v) => `${v.toFixed(2)}×` },
          ];
        } else {
          const topBuyers = [...(sum?.buyers || [])]
            .sort((a, b) => (b.sales12m || 0) - (a.sales12m || 0))
            .slice(0, 5)
            .map((b) => b.buyer);
          lines = topBuyers.map((k, idx) => ({
            label: k,
            fn: (p) => p.buyerGmroi?.[k] ?? null,
            color: PALETTE[idx % PALETTE.length],
            fmt: (v) => `${v.toFixed(2)}×`,
          }));
        }
      } else if (dim === 'cate') {
        isMultiGmroi = true;
        const pick = state.trendGmroiPick;
        if (pick && pick !== '__TOP5__') {
          lines = [
            { label: pick, fn: (p) => p.cateGmroi?.[pick] ?? null, color: '#0f5c9c', fmt: (v) => `${v.toFixed(2)}×` },
            { label: '全公司平均', fn: (p) => p.gmroi ?? null, color: '#64748b', dashed: true, fmt: (v) => `${v.toFixed(2)}×` },
          ];
        } else {
          const topCates = [...(sum?.cates || [])]
            .filter((c) => c.mch1 !== '總計')
            .sort((a, b) => (b.annSales || 0) - (a.annSales || 0))
            .slice(0, 5)
            .map((c) => c.mch1);
          lines = topCates.map((k, idx) => ({
            label: k,
            fn: (p) => p.cateGmroi?.[k] ?? null,
            color: PALETTE[idx % PALETTE.length],
            fmt: (v) => `${v.toFixed(2)}×`,
          }));
        }
      }

      if (isMultiGmroi) {
        legendBadge = '<span class="badge b-success">↑ 愈高愈好</span>';
      }
    } else if (state.trendMetric === 'activeSku') {
      lines = [
        { label: '實質活躍 SKU', fn: (p) => p.active_sku, color: '#0f5c9c', fmt: (v) => fmtInt(v) },
        { label: '建議理想上限', fn: (p) => p.ideal_max, color: '#1e8449', dashed: true, fmt: (v) => fmtInt(v) },
      ];
      fmtY = (v) => fmtInt(v);
      legendBadge = '<span class="badge b-brand">↓ 貼近綠色理想上限愈好（代表成功精簡長尾）</span>';
    } else if (state.trendMetric === 'probStock') {
      lines = [{ label: 'P1+P2 問題存貨', fn: (p) => p.prob_stock / 1e6, color: '#b42318', fmt: (v) => `$${v.toFixed(1)}M` }];
      fmtY = (v) => `$${v.toFixed(0)}M`;
      legendBadge = '<span class="badge b-success">↓ 愈低愈好（代表問題存貨資金積壓減少）</span>';
    } else {
      lines = [{ label: '長尾在途件數', fn: (p) => p.po_alert_qty / 1000, color: '#d97706', fmt: (v) => `${Math.round(v)}K` }];
      fmtY = (v) => `${Math.round(v)}K`;
      legendBadge = '<span class="badge b-success">↓ 愈低愈好（代表冗餘在途採購單已截停）</span>';
    }

    if (lines.length > 1) {
      legendHtml =
        lines
          .map((l) => {
            const isHidden = state.hiddenTrendSeries.has(l.label);
            return `<button type="button" class="legend-item legend-btn${isHidden ? ' is-off' : ''}" data-series-label="${esc(l.label)}" aria-pressed="${isHidden ? 'false' : 'true'}" title="點擊顯示/隱藏「${esc(l.label)}」"><span class="legend-swatch" style="background:${l.color}"></span>${esc(l.label)}${l.dashed ? '（虛線）' : ''}</button>`;
          })
          .join('') + legendBadge;
    } else {
      legendHtml =
        lines
          .map((l) => `<span class="legend-item"><span class="legend-swatch" style="background:${l.color}"></span>${esc(l.label)}</span>`)
          .join('') + legendBadge;
    }

    let visibleLines = lines.filter((l) => !state.hiddenTrendSeries.has(l.label));
    if (!visibleLines.length) {
      state.hiddenTrendSeries.clear();
      visibleLines = lines;
    }

    const allVals = visibleLines.flatMap((l) => pts.map(l.fn)).filter((v) => v != null && Number.isFinite(v));
    if (!allVals.length) {
      $('trend_chart_wrap').innerHTML = '<div class="muted text-center" style="padding:40px;">此維度暫無足夠跨期數據</div>';
      $('trend_legend').innerHTML = legendHtml;
      return;
    }

    const rawMin = Math.min(...allVals);
    const rawMax = Math.max(...allVals);
    const span = rawMax - rawMin || Math.max(0.5, Math.abs(rawMax) * 0.2);
    const yMin = Math.max(0, rawMin - span * 0.16);
    const yMax = rawMax + span * 0.16;
    const yAt = (v) => padT + plotH - ((v - yMin) / (yMax - yMin || 1)) * plotH;

    let svg = `<svg class="chart-svg${animate ? ' exec-anim' : ''}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">`;
    for (let i = 0; i <= 4; i++) {
      const val = yMin + ((yMax - yMin) * i) / 4;
      const y = yAt(val);
      svg += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#e2e8f0" stroke-width="1" />`;
      svg += `<text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="#64748b" font-size="11">${fmtY(val)}</text>`;
    }

    pts.forEach((p, i) => {
      const x = xAt(i);
      const isSel = p.report_date === state.selectedDate;
      if (isSel) svg += `<rect x="${x - 22}" y="${padT - 6}" width="44" height="${plotH + 12}" rx="6" fill="#eaf2fb" opacity="0.85" />`;
      svg += `<text x="${x}" y="${H - 10}" text-anchor="middle" fill="${isSel ? '#0f5c9c' : '#64748b'}" font-weight="${isSel ? '700' : '500'}" font-size="11">${esc(p.report_date.slice(5))}</text>`;
    });

    svg += '<g class="exec-line-reveal">';
    visibleLines.forEach((line) => {
      svg += `<g class="exec-series" data-series-label="${esc(line.label)}">`;
      const validPts = pts.map((p, i) => ({ p, i, val: line.fn(p) })).filter((x) => x.val != null && Number.isFinite(x.val));
      if (validPts.length > 1) {
        const d = validPts.map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${xAt(pt.i).toFixed(1)} ${yAt(pt.val).toFixed(1)}`).join(' ');
        if (!line.dashed && !isMultiGmroi) {
          const areaD = `${d} L ${xAt(validPts[validPts.length - 1].i).toFixed(1)} ${(padT + plotH).toFixed(1)} L ${xAt(validPts[0].i).toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;
          svg += `<path d="${areaD}" fill="${line.color}" opacity="0.07" />`;
        }
        svg += `<path class="exec-line-path" d="${d}" fill="none" stroke="${line.color}" stroke-width="${line.dashed ? 2 : isMultiGmroi ? 2.2 : 2.8}" ${line.dashed ? 'stroke-dasharray="6 4"' : ''} />`;
      }
      validPts.forEach((pt, idx) => {
        const x = xAt(pt.i);
        const y = yAt(pt.val);
        const isSel = pt.p.report_date === state.selectedDate;
        const isLast = idx === validPts.length - 1;
        if (isLast && visibleLines.length <= 2) {
          svg += `<circle class="exec-last-halo" cx="${x}" cy="${y}" r="6.5" fill="none" stroke="${line.color}" stroke-width="1.6" />`;
        }
        svg += `<circle cx="${x}" cy="${y}" r="${isSel ? 5 : 3.5}" fill="#fff" stroke="${line.color}" stroke-width="${isSel ? 2.8 : 2}" />`;
        if (isMultiGmroi) {
          if (isLast) {
            svg += `<text class="exec-fade-in" x="${x + 8}" y="${y + 4}" text-anchor="start" fill="${line.color}" font-weight="700" font-size="10.5">${line.fmt(pt.val)}</text>`;
          }
        } else if (!line.dashed || isLast) {
          svg += `<text class="exec-fade-in" x="${x}" y="${y - 10}" text-anchor="middle" fill="${isSel ? line.color : '#334155'}" font-weight="${isSel ? '800' : '600'}" font-size="11">${line.fmt(pt.val)}</text>`;
        }
      });
      svg += '</g>';
    });
    svg += '</g>';

    // Crosshair + per-date hover columns
    svg += `<line class="exec-guide" x1="0" x2="0" y1="${padT}" y2="${padT + plotH}" stroke="#94a3b8" stroke-width="1" stroke-dasharray="3 3" opacity="0" />`;
    const slotW = pts.length > 1 ? plotW / (pts.length - 1) : plotW;
    pts.forEach((p, i) => {
      const cx = xAt(i);
      const rx = Math.max(padL - 8, cx - slotW / 2);
      const rw = Math.min(W - padR + 8 - rx, slotW);
      svg += `<rect class="exec-col-hit" data-pt-idx="${i}" x="${rx.toFixed(1)}" y="${padT}" width="${Math.max(12, rw).toFixed(1)}" height="${plotH}" fill="transparent" />`;
    });

    svg += '</svg>';
    const wrap = $('trend_chart_wrap');
    const legendEl = $('trend_legend');
    wrap.innerHTML = svg;
    legendEl.innerHTML =
      legendHtml + (pts.length === 1 ? '<span class="muted">（目前僅有 1 期數據，下週上載後將自動連成每週趨勢線）</span>' : '');

    const svgEl = wrap.querySelector('svg');
    if (animate) clearAnimLater(svgEl);
    const guideEl = svgEl?.querySelector('.exec-guide');
    wrap.querySelectorAll('.exec-col-hit').forEach((hit) => {
      const idx = Number(hit.dataset.ptIdx);
      const p = pts[idx];
      const cx = xAt(idx);
      hit.addEventListener('mousemove', (e) => {
        if (guideEl) {
          guideEl.setAttribute('x1', cx.toFixed(1));
          guideEl.setAttribute('x2', cx.toFixed(1));
          guideEl.setAttribute('opacity', '0.9');
        }
        const rowsHtml = visibleLines
          .map((line) => {
            const val = line.fn(p);
            const txt = val != null && Number.isFinite(val) ? line.fmt(val) : '—';
            return `<div><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${line.color};margin-right:6px"></span>${esc(line.label)}：<strong>${esc(txt)}</strong></div>`;
          })
          .join('');
        showChartTip(e, `<div class="tip-title">${esc(p.report_date)}</div>${rowsHtml}`);
      });
      hit.addEventListener('mouseleave', () => {
        if (guideEl) guideEl.setAttribute('opacity', '0');
        hideChartTip();
      });
    });

    if (lines.length > 1 && svgEl) {
      legendEl.querySelectorAll('.legend-btn[data-series-label]').forEach((btn) => {
        const lbl = btn.dataset.seriesLabel;
        btn.addEventListener('mouseenter', () => {
          if (state.hiddenTrendSeries.has(lbl)) return;
          svgEl.classList.add('has-focus');
          svgEl.querySelectorAll('.exec-series').forEach((g) => {
            g.classList.toggle('is-focused', g.dataset.seriesLabel === lbl);
          });
          btn.classList.add('is-active-hover');
        });
        btn.addEventListener('mouseleave', () => {
          svgEl.classList.remove('has-focus');
          svgEl.querySelectorAll('.exec-series').forEach((g) => g.classList.remove('is-focused'));
          btn.classList.remove('is-active-hover');
        });
        btn.addEventListener('click', () => {
          if (state.hiddenTrendSeries.has(lbl)) {
            state.hiddenTrendSeries.delete(lbl);
          } else {
            const remaining = lines.filter((l) => !state.hiddenTrendSeries.has(l.label)).length;
            if (remaining <= 1) return;
            state.hiddenTrendSeries.add(lbl);
          }
          renderTrendChart(pts, { animate: false });
        });
      });
    }
  }

  /* ---- Shared Floating Tooltip & Helpers for Diagnostic Charts ---- */
  function clearAnimLater(svg, ms = 480) {
    if (!svg) return;
    setTimeout(() => {
      if (svg.isConnected) svg.classList.remove('exec-anim');
    }, ms);
  }

  function bindGroupFocus(svg, selector, onEnter, onLeave) {
    if (!svg) return;
    const nodes = svg.querySelectorAll(selector);
    nodes.forEach((el) => {
      el.addEventListener('mouseenter', () => {
        svg.classList.add('has-focus');
        nodes.forEach((n) => n.classList.toggle('is-focused', n === el));
        if (onEnter) onEnter(el);
      });
      el.addEventListener('mouseleave', () => {
        svg.classList.remove('has-focus');
        nodes.forEach((n) => n.classList.remove('is-focused'));
        if (onLeave) onLeave(el);
      });
    });
  }

  function bindLegendFilter(legendEl, svg, attrName, targetSelector, opts) {
    if (!legendEl || !svg) return;
    const focusCls = opts?.focusClass || 'has-focus';
    const itemCls = opts?.itemClass || 'is-focused';
    legendEl.querySelectorAll(`.legend-btn[${attrName}]`).forEach((btn) => {
      const val = btn.getAttribute(attrName);
      btn.addEventListener('mouseenter', () => {
        svg.classList.add(focusCls);
        svg.querySelectorAll(targetSelector).forEach((el) => {
          el.classList.toggle(itemCls, el.getAttribute(attrName) === val);
        });
        btn.classList.add('is-active-hover');
      });
      btn.addEventListener('mouseleave', () => {
        svg.classList.remove(focusCls);
        svg.querySelectorAll(targetSelector).forEach((el) => el.classList.remove(itemCls));
        btn.classList.remove('is-active-hover');
      });
    });
  }
  function showChartTip(e, html) {
    const tip = $('exec_chart_tip');
    if (!tip) return;
    tip.innerHTML = html;
    tip.classList.remove('hidden');
    const pad = 12;
    let x = e.clientX + pad;
    let y = e.clientY + pad;
    const r = tip.getBoundingClientRect();
    if (x + r.width > window.innerWidth - 8) x = e.clientX - r.width - pad;
    if (y + r.height > window.innerHeight - 8) y = e.clientY - r.height - pad;
    tip.style.left = `${Math.max(8, x)}px`;
    tip.style.top = `${Math.max(8, y)}px`;
  }

  function hideChartTip() {
    const tip = $('exec_chart_tip');
    if (tip) tip.classList.add('hidden');
  }

  function shortLabel(s, maxLen = 14) {
    const str = String(s || '');
    return str.length > maxLen ? `${str.slice(0, maxLen - 1)}…` : str;
  }

  /* ---- Chart 1: GMROI Margin x Turnover Bubble Chart ---- */
  function renderBubbleChart() {
    const wrap = $('bubble_chart_wrap');
    const legend = $('bubble_legend');
    if (!wrap || !state.overview?.summary) return;
    const { selected, summary } = state.overview;
    const isCate = state.bubbleDim === 'cate';

    const raw = isCate
      ? (summary.cates || [])
          .filter((c) => c.mch1 && c.mch1 !== '總計' && (c.stockCost || 0) > 0 && c.gpPct != null)
          .map((c) => ({
            name: c.mch1,
            gpPct: Number(c.gpPct) * 100,
            turn: (c.annSales || 0) / c.stockCost,
            stock: c.stockCost,
            sales: c.annSales || 0,
            gmroi: c.gmroi,
            sku: c.activeSku || 0,
          }))
      : (summary.buyers || [])
          .filter((b) => b.buyer && (b.stockCost || 0) > 0 && b.gpPct != null)
          .map((b) => ({
            name: b.buyer,
            gpPct: Number(b.gpPct) * 100,
            turn: (b.sales12m || 0) / b.stockCost,
            stock: b.stockCost,
            sales: b.sales12m || 0,
            gmroi: b.gmroi,
            sku: b.activeSku || 0,
          }));

    const items = raw
      .filter((d) => Number.isFinite(d.gpPct) && Number.isFinite(d.turn) && d.turn >= 0)
      .sort((a, b) => b.stock - a.stock);

    if (!items.length) {
      wrap.innerHTML = '<div class="muted text-center" style="padding:40px;">此維度暫無足夠存貨與毛利數據</div>';
      legend.innerHTML = '';
      return;
    }

    const W = 560;
    const H = 290;
    const padL = 48;
    const padR = 24;
    const padT = 18;
    const padB = 40;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const maxTurnRaw = Math.max(...items.map((d) => d.turn));
    const xMax = Math.max(4, Math.ceil(maxTurnRaw * 1.12));
    const xMin = 0;
    const gpVals = items.map((d) => d.gpPct);
    const yMin = Math.max(0, Math.floor((Math.min(...gpVals) - 5) / 5) * 5);
    const yMax = Math.min(100, Math.ceil((Math.max(...gpVals) + 6) / 5) * 5);
    const ySpan = Math.max(10, yMax - yMin);

    const sx = (v) => padL + ((v - xMin) / (xMax - xMin)) * plotW;
    const sy = (v) => padT + plotH - ((v - yMin) / ySpan) * plotH;
    const maxStock = Math.max(1, ...items.map((d) => d.stock));
    const sr = (st) => 7 + Math.sqrt(st / maxStock) * 20;

    let svg = `<svg class="diag-svg exec-anim" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">`;

    // Grid lines
    for (let i = 0; i <= 4; i++) {
      const yv = yMin + (ySpan * i) / 4;
      const y = sy(yv);
      svg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-width="1" />`;
      svg += `<text x="${padL - 7}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="11">${yv.toFixed(0)}%</text>`;
    }
    const xTicks = 5;
    for (let i = 0; i <= xTicks; i++) {
      const xv = xMin + ((xMax - xMin) * i) / xTicks;
      const x = sx(xv);
      svg += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${H - padB}" stroke="#e2e8f0" stroke-width="1" />`;
      svg += `<text x="${x.toFixed(1)}" y="${H - padB + 16}" text-anchor="middle" fill="#64748b" font-size="11">${xv.toFixed(1)}×</text>`;
    }

    // Iso-GMROI curves: gpPct = (G * 100) / turn
    const bench = selected?.gmroi != null && selected.gmroi > 0 ? Number(selected.gmroi) : 2.0;
    const isoLevels = [1.0, bench, Math.round(bench * 1.5 * 10) / 10].filter(
      (v, idx, arr) => v > 0 && arr.indexOf(v) === idx,
    );
    isoLevels.forEach((g) => {
      const pts = [];
      const steps = 40;
      for (let i = 1; i <= steps; i++) {
        const t = xMin + ((xMax - xMin) * i) / steps;
        if (t <= 0.1) continue;
        const gp = (g * 100) / t;
        if (gp >= yMin && gp <= yMax) pts.push(`${sx(t).toFixed(1)},${sy(gp).toFixed(1)}`);
      }
      if (pts.length > 1) {
        const isBench = Math.abs(g - bench) < 0.001;
        svg += `<polyline class="exec-fade-in" fill="none" stroke="${isBench ? '#0f5c9c' : '#94a3b8'}" stroke-width="${isBench ? 1.6 : 1}" stroke-dasharray="${isBench ? '5,4' : '3,3'}" opacity="${isBench ? 0.85 : 0.6}" points="${pts.join(' ')}" />`;
        const lastPt = pts[pts.length - 1].split(',');
        svg += `<text class="exec-fade-in" x="${Number(lastPt[0]) - 2}" y="${Math.max(padT + 11, Number(lastPt[1]) - 4)}" text-anchor="end" fill="${isBench ? '#0f5c9c' : '#64748b'}" font-size="10.5" font-weight="${isBench ? '700' : '500'}">${isBench ? `基準 ${g.toFixed(2)}×` : `${g.toFixed(1)}×`}</text>`;
      }
    });

    // Bubbles (draw larger first so smaller remain clickable)
    const labelLimit = items.length <= 10 ? items.length : 8;
    items.forEach((d, idx) => {
      const cx = sx(d.turn);
      const cy = sy(d.gpPct);
      const r = sr(d.stock);
      const g = d.gmroi ?? 0;
      const tier = g >= 2.5 ? 'excellent' : g >= 1.5 ? 'good' : g >= 1.0 ? 'low' : 'loss';
      const color = g >= 2.5 ? '#1e8449' : g >= 1.5 ? '#0f5c9c' : g >= 1.0 ? '#d97706' : '#b42318';
      svg += `<g class="hover-hit" data-bubble-idx="${idx}" data-tier="${tier}">`;
      svg += `<circle class="exec-bubble-dot" style="animation-delay:${Math.min(idx * 18, 220)}ms" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${color}" fill-opacity="0.22" stroke="${color}" stroke-width="2" />`;
      if (idx < labelLimit) {
        svg += `<text class="exec-fade-in" x="${cx.toFixed(1)}" y="${Math.max(padT + 11, cy - r - 4).toFixed(1)}" text-anchor="middle" fill="#1e293b" font-size="10.5" font-weight="600">${esc(shortLabel(d.name, 13))}</text>`;
      }
      svg += '</g>';
    });

    svg += `<text x="${(padL + plotW / 2).toFixed(1)}" y="${H - 4}" text-anchor="middle" fill="#475569" font-size="11">年化存貨周轉率（12M Sales ÷ 全線存貨成本）</text>`;
    svg += `<text x="13" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" fill="#475569" font-size="11" transform="rotate(-90 13 ${(padT + plotH / 2).toFixed(1)})">毛利率 GP%</text>`;
    svg += '</svg>';

    wrap.innerHTML = svg;
    legend.innerHTML =
      '<button type="button" class="legend-item legend-btn" data-tier="excellent"><span class="legend-swatch" style="background:#1e8449"></span>≥2.5× 優秀</button>' +
      '<button type="button" class="legend-item legend-btn" data-tier="good"><span class="legend-swatch" style="background:#0f5c9c"></span>1.5–2.5× 達標</button>' +
      '<button type="button" class="legend-item legend-btn" data-tier="low"><span class="legend-swatch" style="background:#d97706"></span>1.0–1.5× 偏低</button>' +
      '<button type="button" class="legend-item legend-btn" data-tier="loss"><span class="legend-swatch" style="background:#b42318"></span>&lt;1.0× 未回本</button>';

    const bubbleSvg = wrap.querySelector('svg');
    clearAnimLater(bubbleSvg);
    bindGroupFocus(bubbleSvg, '[data-bubble-idx]');
    bindLegendFilter(legend, bubbleSvg, 'data-tier', '[data-bubble-idx]');

    wrap.querySelectorAll('[data-bubble-idx]').forEach((el) => {
      const d = items[Number(el.dataset.bubbleIdx)];
      el.addEventListener('mousemove', (e) => {
        showChartTip(
          e,
          `<div class="tip-title">${esc(d.name)}</div>` +
            `<div>全線 GMROI：<strong>${fmtGmroi(d.gmroi)}</strong></div>` +
            `<div>毛利率 GP%：<strong>${d.gpPct.toFixed(1)}%</strong></div>` +
            `<div>存貨周轉率：<strong>${d.turn.toFixed(2)}× / 年</strong></div>` +
            `<div>全線存貨：<strong>${fmtM(d.stock)}</strong> · 活躍 ${fmtInt(d.sku)} SKU</div>` +
            `<div class="tip-hint">點擊氣泡鑽取 SKU 明細 →</div>`,
        );
      });
      el.addEventListener('mouseleave', hideChartTip);
      el.addEventListener('click', () => {
        hideChartTip();
        jumpToSkuFilter(isCate ? { cate: d.name } : { buyer: d.name });
      });
    });
  }

  /* ---- Chart 2: Shop vs Total GMROI Dumbbell Chart ---- */
  function renderDumbbellChart() {
    const wrap = $('dumbbell_chart_wrap');
    const legend = $('dumbbell_legend');
    if (!wrap || !state.overview?.summary) return;
    const { selected, summary } = state.overview;
    const isCate = state.dumbbellDim === 'cate';

    const raw = isCate
      ? (summary.cates || [])
          .filter((c) => c.mch1 && c.mch1 !== '總計' && c.gmroi != null && c.shopGmroi != null)
          .map((c) => ({
            name: c.mch1,
            total: Number(c.gmroi),
            shop: Number(c.shopGmroi),
            stock: c.stockCost || 0,
            sku: c.activeSku || 0,
          }))
      : (summary.buyers || [])
          .filter((b) => b.buyer && b.gmroi != null && b.shopGmroi != null)
          .map((b) => ({
            name: b.buyer,
            total: Number(b.gmroi),
            shop: Number(b.shopGmroi),
            stock: b.stockCost || 0,
            sku: b.activeSku || 0,
          }));

    if (!raw.length) {
      wrap.innerHTML = '<div class="muted text-center" style="padding:40px;">此維度暫無店舖 vs 全線 GMROI 對照數據</div>';
      legend.innerHTML = '';
      return;
    }

    const sorted = [...raw]
      .sort((a, b) => (state.dumbbellSort === 'gap' ? (b.shop - b.total) - (a.shop - a.total) : a.total - b.total))
      .slice(0, 10);

    const W = 560;
    const rowH = 29;
    const padL = 114;
    const padR = 30;
    const padT = 16;
    const padB = 28;
    const H = padT + sorted.length * rowH + padB;
    const plotW = W - padL - padR;

    const maxVal = Math.max(3, ...sorted.map((d) => Math.max(d.total, d.shop))) * 1.08;
    const sx = (v) => padL + (Math.min(maxVal, Math.max(0, v)) / maxVal) * plotW;

    let svg = `<svg class="diag-svg exec-anim" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">`;

    const ticks = 5;
    for (let i = 0; i <= ticks; i++) {
      const v = (maxVal * i) / ticks;
      const x = sx(v);
      svg += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${H - padB}" stroke="#e2e8f0" stroke-width="1" />`;
      svg += `<text x="${x.toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="#64748b" font-size="11">${v.toFixed(1)}×</text>`;
    }

    if (selected?.gmroi != null && selected.gmroi > 0) {
      const bx = sx(Number(selected.gmroi));
      svg += `<line x1="${bx.toFixed(1)}" y1="${padT}" x2="${bx.toFixed(1)}" y2="${H - padB}" stroke="#0f5c9c" stroke-dasharray="4,3" stroke-width="1.4" opacity="0.7" />`;
    }

    sorted.forEach((d, i) => {
      const y = padT + i * rowH + rowH / 2;
      const x1 = sx(d.total);
      const x2 = sx(d.shop);
      const gap = d.shop - d.total;
      const barColor = gap >= 2.5 ? '#d97706' : '#0891b2';
      svg += `<g class="hover-hit exec-row-hit" data-db-idx="${i}" style="animation-delay:${i * 22}ms">`;
      svg += `<rect x="${padL}" y="${(y - 13).toFixed(1)}" width="${plotW}" height="26" fill="transparent" />`;
      svg += `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#1e293b" font-size="11.5" font-weight="600">${esc(shortLabel(d.name, 14))}</text>`;
      svg += `<line x1="${x1.toFixed(1)}" y1="${y.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${barColor}" stroke-width="4" stroke-linecap="round" opacity="0.55" />`;
      svg += `<circle cx="${x1.toFixed(1)}" cy="${y.toFixed(1)}" r="5.5" fill="#0f5c9c" />`;
      svg += `<circle cx="${x2.toFixed(1)}" cy="${y.toFixed(1)}" r="5.5" fill="#fff" stroke="#0891b2" stroke-width="2.4" />`;
      if (Math.abs(x2 - x1) > 36) {
        svg += `<text x="${((x1 + x2) / 2).toFixed(1)}" y="${(y - 7).toFixed(1)}" text-anchor="middle" fill="${gap >= 2.5 ? '#b45309' : '#475569'}" font-size="10.5" font-weight="600">${gap >= 0 ? `-${gap.toFixed(2)}×` : `+${Math.abs(gap).toFixed(2)}×`}</text>`;
      }
      svg += '</g>';
    });

    svg += '</svg>';
    wrap.innerHTML = svg;
    const dbSvg = wrap.querySelector('svg');
    clearAnimLater(dbSvg);
    bindGroupFocus(dbSvg, '[data-db-idx]');
    legend.innerHTML =
      '<span class="legend-item"><span class="legend-swatch" style="background:#0f5c9c;height:8px;width:8px;border-radius:50%"></span>全線 GMROI（含倉庫）</span>' +
      '<span class="legend-item"><span class="legend-swatch" style="background:#fff;border:2px solid #0891b2;height:8px;width:8px;border-radius:50%"></span>店舖 GMROI（不含倉）</span>' +
      '<span class="legend-item"><span class="legend-swatch" style="background:#d97706"></span>落差 ≥ 2.5×（倉存拖累顯著）</span>';

    wrap.querySelectorAll('[data-db-idx]').forEach((el) => {
      const d = sorted[Number(el.dataset.dbIdx)];
      const gap = d.shop - d.total;
      el.addEventListener('mousemove', (e) => {
        showChartTip(
          e,
          `<div class="tip-title">${esc(d.name)}</div>` +
            `<div>店舖 GMROI（不含倉）：<strong>${fmtGmroi(d.shop)}</strong></div>` +
            `<div>全線 GMROI（含倉庫）：<strong>${fmtGmroi(d.total)}</strong></div>` +
            `<div>倉存拖累落差：<strong>${gap >= 0 ? `-${gap.toFixed(2)}×` : `+${Math.abs(gap).toFixed(2)}×`}</strong></div>` +
            `<div>全線存貨：<strong>${fmtM(d.stock)}</strong> · 活躍 ${fmtInt(d.sku)} SKU</div>` +
            `<div class="tip-hint">點擊檢視 SKU 明細 →</div>`,
        );
      });
      el.addEventListener('mouseleave', hideChartTip);
      el.addEventListener('click', () => {
        hideChartTip();
        jumpToSkuFilter(isCate ? { cate: d.name } : { buyer: d.name });
      });
    });
  }

  /* ---- Chart 4: SKU 80/20 Pareto Efficiency Curve ---- */
  function renderParetoChart() {
    const wrap = $('pareto_chart_wrap');
    const legend = $('pareto_legend');
    const noteEl = $('pareto_note');
    if (!wrap) return;
    const pareto = state.overview?.charts?.pareto;
    if (!pareto || !pareto.points?.length) {
      wrap.innerHTML = '<div class="muted text-center" style="padding:40px;">此歷史期數僅保留彙總，無 SKU 明細可供繪製帕累托曲線</div>';
      if (legend) legend.innerHTML = '';
      return;
    }

    const pts = pareto.points;
    const W = 560;
    const H = 285;
    const padL = 46;
    const padR = 22;
    const padT = 18;
    const padB = 40;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const sx = (v) => padL + (v / 100) * plotW;
    const sy = (v) => padT + plotH - (v / 100) * plotH;

    const keepPct = Math.max(0, Math.min(100, 100 - pareto.cutPct));
    const cutX = sx(keepPct);

    let svg = `<svg class="diag-svg exec-anim" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">`;

    // Shaded Cut Zone
    let cutCalloutSvg = '';
    if (pareto.cutPct > 0.5) {
      const zoneW = sx(100) - cutX;
      svg += `<rect class="exec-fade-in" x="${cutX.toFixed(1)}" y="${padT}" width="${zoneW.toFixed(1)}" height="${plotH}" fill="#b42318" fill-opacity="0.08" />`;
      svg += `<line class="exec-fade-in" x1="${cutX.toFixed(1)}" y1="${padT}" x2="${cutX.toFixed(1)}" y2="${H - padB}" stroke="#b42318" stroke-dasharray="4,3" stroke-width="1.4" />`;
      // Place callout box in the open lower-middle region (y ~ 36%-64%) so curves near 90%-100% never overlap it
      const boxW = Math.min(Math.max(122, zoneW - 14), 152);
      const boxH = 54;
      const cx = Math.min(sx(100) - boxW / 2 - 6, Math.max(cutX + boxW / 2 + 6, (cutX + sx(100)) / 2));
      const boxY = sy(58);
      cutCalloutSvg =
        `<g class="exec-fade-in">` +
        `<rect x="${(cx - boxW / 2).toFixed(1)}" y="${boxY.toFixed(1)}" width="${boxW.toFixed(1)}" height="${boxH}" rx="6" fill="#ffffff" fill-opacity="0.92" stroke="#fca5a5" stroke-width="1" />` +
        `<text x="${cx.toFixed(1)}" y="${(boxY + 17).toFixed(1)}" text-anchor="middle" fill="#b42318" font-size="11" font-weight="700">建議精簡區 (${pareto.cutPct.toFixed(1)}%)</text>` +
        `<text x="${cx.toFixed(1)}" y="${(boxY + 33).toFixed(1)}" text-anchor="middle" fill="#7f1d1d" font-size="10.5">僅佔 ${pareto.cutSalesPct.toFixed(1)}% 銷售</text>` +
        `<text x="${cx.toFixed(1)}" y="${(boxY + 47).toFixed(1)}" text-anchor="middle" fill="#7f1d1d" font-size="10.5">佔用 ${pareto.cutStockPct.toFixed(1)}% 存貨</text>` +
        `</g>`;
    }

    // Grid
    [0, 20, 40, 60, 80, 100].forEach((v) => {
      const y = sy(v);
      svg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${v === 80 ? '#94a3b8' : '#e2e8f0'}" stroke-dasharray="${v === 80 ? '3,3' : ''}" stroke-width="1" />`;
      svg += `<text x="${padL - 7}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="11">${v}%</text>`;
      const x = sx(v);
      svg += `<text x="${x.toFixed(1)}" y="${H - padB + 16}" text-anchor="middle" fill="#64748b" font-size="11">${v}%</text>`;
    });

    const salesPts = pts.map((p) => `${sx(p.skuPct).toFixed(1)},${sy(p.salesPct).toFixed(1)}`).join(' ');
    const stockPts = pts.map((p) => `${sx(p.skuPct).toFixed(1)},${sy(p.stockPct).toFixed(1)}`).join(' ');

    svg += '<g class="exec-line-reveal">';
    svg += `<polyline fill="none" stroke="#0f5c9c" stroke-width="2.6" points="${salesPts}" />`;
    svg += `<polyline fill="none" stroke="#d97706" stroke-width="2.4" stroke-dasharray="6,3" points="${stockPts}" />`;

    pts.forEach((p, idx) => {
      if (idx === 0) return;
      const x = sx(p.skuPct);
      svg += `<g class="hover-hit" data-par-idx="${idx}">`;
      svg += `<circle cx="${x.toFixed(1)}" cy="${sy(p.salesPct).toFixed(1)}" r="4" fill="#fff" stroke="#0f5c9c" stroke-width="2" />`;
      svg += `<circle cx="${x.toFixed(1)}" cy="${sy(p.stockPct).toFixed(1)}" r="3.8" fill="#fff" stroke="#d97706" stroke-width="2" />`;
      svg += '</g>';
    });
    svg += '</g>';
    svg += `<line class="exec-guide" x1="0" x2="0" y1="${padT}" y2="${H - padB}" stroke="#94a3b8" stroke-width="1" stroke-dasharray="3 3" opacity="0" />`;
    svg += cutCalloutSvg;

    svg += `<text x="${(padL + plotW / 2).toFixed(1)}" y="${H - 4}" text-anchor="middle" fill="#475569" font-size="11">累計活躍 SKU 佔比（共 ${fmtInt(pareto.activeSku)} 個，按 12M 銷售額由高至低排序）</text>`;
    svg += '</svg>';

    wrap.innerHTML = svg;
    const parSvg = wrap.querySelector('svg');
    clearAnimLater(parSvg);
    const parGuide = parSvg?.querySelector('.exec-guide');
    bindGroupFocus(
      parSvg,
      '[data-par-idx]',
      (el) => {
        const p = pts[Number(el.dataset.parIdx)];
        if (parGuide && p) {
          const gx = sx(p.skuPct).toFixed(1);
          parGuide.setAttribute('x1', gx);
          parGuide.setAttribute('x2', gx);
          parGuide.setAttribute('opacity', '0.9');
        }
      },
      () => {
        if (parGuide) parGuide.setAttribute('opacity', '0');
      },
    );
    legend.innerHTML =
      '<span class="legend-item"><span class="legend-swatch" style="background:#0f5c9c"></span>累計年化銷售 %</span>' +
      '<span class="legend-item"><span class="legend-swatch" style="background:#d97706"></span>累計全線存貨 %（虛線）</span>' +
      '<span class="legend-item"><span class="legend-swatch" style="background:#b42318"></span>建議精簡長尾區</span>';

    if (noteEl) {
      noteEl.innerHTML =
        `💡 <strong>如何解讀：</strong>橫軸將 ${fmtInt(pareto.activeSku)} 個活躍 SKU 按銷售由高至低排序。` +
        `目前按理想上限可精簡尾部 <strong>${fmtInt(pareto.cutCount)} 個 SKU（${pareto.cutPct.toFixed(1)}%）</strong>，` +
        `此批長尾僅貢獻 <strong>${pareto.cutSalesPct.toFixed(1)}% 銷售</strong>，卻佔用了 <strong>${pareto.cutStockPct.toFixed(1)}% 存貨資金</strong>——` +
        `精簡長尾可顯著釋放現金流且對整體營收影響極微。`;
    }

    wrap.querySelectorAll('[data-par-idx]').forEach((el) => {
      const p = pts[Number(el.dataset.parIdx)];
      el.addEventListener('mousemove', (e) => {
        showChartTip(
          e,
          `<div class="tip-title">前 ${p.skuPct.toFixed(1)}% 活躍 SKU（${fmtInt(p.skuCount)} 個）</div>` +
            `<div>累計銷售貢獻：<strong>${p.salesPct.toFixed(1)}%</strong></div>` +
            `<div>累計存貨佔用：<strong>${p.stockPct.toFixed(1)}%</strong></div>` +
            `<div class="tip-hint">點擊檢視「長尾精簡候選」清單 →</div>`,
        );
      });
      el.addEventListener('mouseleave', hideChartTip);
      el.addEventListener('click', () => {
        hideChartTip();
        jumpToSkuFilter({ tier: '長尾精簡候選' });
      });
    });
  }

  /* ---- Chart 5: Stock Health Stacked Bar by Quadrant ---- */
  function renderStockHealthChart() {
    const wrap = $('health_chart_wrap');
    const legend = $('health_legend');
    if (!wrap) return;
    const charts = state.overview?.charts;
    const isCate = state.healthDim === 'cate';
    const raw = isCate ? charts?.stockHealthByCate || [] : charts?.stockHealthByBuyer || [];
    const rows = raw.filter((r) => r.total > 0).slice(0, 10);

    if (!rows.length) {
      wrap.innerHTML = '<div class="muted text-center" style="padding:40px;">此歷史期數僅保留彙總，無 SKU 明細可供繪製存貨健康結構圖</div>';
      if (legend) legend.innerHTML = '';
      return;
    }

    const W = 560;
    const rowH = 29;
    const padL = 114;
    const padR = 68;
    const padT = 12;
    const padB = 18;
    const H = padT + rows.length * rowH + padB;
    const plotW = W - padL - padR;
    const maxTot = Math.max(1, ...rows.map((r) => r.total));
    const isPct = state.healthMode === 'pct';

    const segDefs = [
      { key: 'healthy', label: '健康主力', color: '#1e8449' },
      { key: 'sick', label: '帶病主力', color: '#d97706' },
      { key: 'optimize', label: '優化調整', color: '#ea580c' },
      { key: 'cut', label: '停單清貨', color: '#b42318' },
      { key: 'other', label: '其他／休眠', color: '#94a3b8' },
    ];

    let svg = `<svg class="diag-svg exec-anim" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">`;

    rows.forEach((r, i) => {
      const y = padT + i * rowH + 5;
      const barH = 18;
      const denom = isPct ? r.total : maxTot;
      let x = padL;
      svg += `<g class="hover-hit" data-hl-idx="${i}">`;
      svg += `<text x="${padL - 8}" y="${y + 13}" text-anchor="end" fill="#1e293b" font-size="11.5" font-weight="600">${esc(shortLabel(r.label, 14))}</text>`;
      svg += `<g class="exec-bar-track" style="animation-delay:${i * 22}ms">`;
      segDefs.forEach((seg) => {
        const val = r[seg.key] || 0;
        if (val <= 0) return;
        const w = (val / denom) * plotW;
        svg += `<rect class="exec-seg" data-seg="${seg.key}" x="${x.toFixed(1)}" y="${y}" width="${Math.max(1.2, w).toFixed(1)}" height="${barH}" fill="${seg.color}" fill-opacity="0.86" />`;
        x += w;
      });
      svg += '</g>';
      const warnPct = r.total > 0 ? (((r.sick + r.cut) / r.total) * 100).toFixed(0) : '0';
      const endLbl = isPct ? `異常 ${warnPct}%` : fmtM(r.total);
      svg += `<text class="exec-fade-in" x="${(x + 7).toFixed(1)}" y="${y + 13}" fill="${isPct && Number(warnPct) >= 30 ? '#b42318' : '#475569'}" font-size="11" font-weight="600">${esc(endLbl)}</text>`;
      svg += '</g>';
    });

    svg += '</svg>';
    wrap.innerHTML = svg;
    legend.innerHTML = segDefs
      .slice(0, 4)
      .map((s) => `<button type="button" class="legend-item legend-btn" data-seg="${s.key}"><span class="legend-swatch" style="background:${s.color};height:9px;width:9px;border-radius:2px"></span>${s.label}</button>`)
      .join('');

    const hlSvg = wrap.querySelector('svg');
    clearAnimLater(hlSvg);
    bindGroupFocus(hlSvg, '[data-hl-idx]');
    bindLegendFilter(legend, hlSvg, 'data-seg', '.exec-seg', { focusClass: 'has-seg-focus', itemClass: 'is-seg-focused' });

    wrap.querySelectorAll('[data-hl-idx]').forEach((el) => {
      const r = rows[Number(el.dataset.hlIdx)];
      const pct = (v) => (r.total > 0 ? `${((v / r.total) * 100).toFixed(1)}%` : '0%');
      el.addEventListener('mousemove', (e) => {
        showChartTip(
          e,
          `<div class="tip-title">${esc(r.label)}（總存貨 ${fmtM(r.total)}）</div>` +
            `<div>🟢 健康主力：<strong>${fmtM(r.healthy)}</strong> (${pct(r.healthy)})</div>` +
            `<div>🟡 帶病主力：<strong>${fmtM(r.sick)}</strong> (${pct(r.sick)})</div>` +
            `<div>🟠 優化調整：<strong>${fmtM(r.optimize)}</strong> (${pct(r.optimize)})</div>` +
            `<div>🔴 停單清貨：<strong>${fmtM(r.cut)}</strong> (${pct(r.cut)})</div>` +
            `<div class="tip-hint">點擊檢視 SKU 明細 →</div>`,
        );
      });
      el.addEventListener('mouseleave', hideChartTip);
      el.addEventListener('click', () => {
        hideChartTip();
        jumpToSkuFilter(isCate ? { cate: r.label } : { buyer: r.label });
      });
    });
  }

  function renderQuadrants(rows) {
    const list = rows.filter((q) => q.quadrant !== '總計');
    const maxStock = Math.max(1, ...list.map((r) => r.stockCost || 0));
    const colors = ['#d97706', '#b42318', '#0f5c9c', '#1e8449', '#94a3b8'];
    const keys = ['帶病主力', '立即停單清貨', '優化調整', '健康主力', ''];
    $('quad_list').innerHTML = list
      .map((q, i) => {
        const pct = Math.max(2, ((q.stockCost || 0) / maxStock) * 100);
        return `
        <div class="quad-item" data-jump-quad="${esc(keys[i] || '')}">
          <div class="quad-top">
            <span class="quad-name">${esc(q.quadrant)}</span>
            <span class="badge b-muted num">${fmtInt(q.sku)} SKU (${fmtPct(q.skuShare)})</span>
          </div>
          <div class="quad-metrics num">
            <span>存貨 <strong>${fmtM(q.stockCost)}</strong> (${fmtPct(q.stockShare)})</span>
            <span>銷售佔比 <strong>${fmtPct(q.salesShare)}</strong></span>
            <span>GMROI <strong>${fmtGmroi(q.gmroi)}</strong></span>
            ${q.poQty ? `<span>在途 <strong>${fmtInt(q.poQty)}</strong> 件</span>` : ''}
          </div>
          <div class="quad-bar-bg"><div class="quad-bar-fill" style="width:${pct.toFixed(1)}%;background:${colors[i % colors.length]};"></div></div>
        </div>`;
      })
      .join('');
  }

  function renderRetentionTable(rows) {
    // Keep only the first occurrence of each tier (protects existing uploaded batches from cross-tab duplicates)
    const seen = new Set();
    const unique = rows.filter((r) => {
      if (seen.has(r.tier)) return false;
      seen.add(r.tier);
      return true;
    });
    const sorted = sortRows(unique, 'retention', (r) => r.tier === '總計');
    $('retention_tbody').innerHTML = sorted
      .map((r) => {
        const isTot = r.tier === '總計';
        const tierKey = r.tier.includes('非活躍') ? '非活躍／待清' : r.tier;
        return `
        <tr class="${isTot ? 'total-row' : 'clickable'}" ${!isTot ? `data-jump-tier="${esc(tierKey)}"` : ''}>
          <td class="fw-600">${esc(r.tier)}</td>
          <td class="text-right num">${fmtInt(r.sku)}</td>
          <td class="text-right num">${fmtPct(r.activeShare)}</td>
          <td class="text-right num">${fmtM(r.annSales)}</td>
          <td class="text-right num">
            <div class="mini-bar-wrap">
              <span>${fmtPct(r.salesShare)}</span>
              <div class="mini-bar"><span style="width:${Math.min(100, (r.salesShare || 0) * 100).toFixed(1)}%"></span></div>
            </div>
          </td>
          <td class="text-right num">${fmtM(r.annGp)}</td>
          <td class="text-right num">${fmtPct(r.gpShare)}</td>
          <td class="text-right num">${fmtPct(r.gpPct)}</td>
          <td class="text-right num">${fmtM(r.stockCost)}</td>
          <td class="text-right">${gmroiBadge(r.gmroi)}</td>
          <td class="text-right num muted">${fmtGmroi(r.shopGmroi)}</td>
          <td style="font-size:11.5px;color:var(--muted);max-width:260px;">${esc(r.action)}</td>
        </tr>`;
      })
      .join('');
  }

  function renderPlCompare(rows) {
    const list = rows.filter((r) => r.group !== '總計');
    $('pl_compare').innerHTML = list
      .map(
        (r, idx) => `
      <div class="pl-box ${idx === 0 ? 'highlight' : ''}">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span class="fw-700" style="font-size:14px;color:var(--ink);">${idx === 0 ? '⭐ ' : ''}${esc(r.group)}</span>
          ${gmroiBadge(r.gmroi)}
        </div>
        <div class="pl-metrics num">
          <div><div class="pl-m-label">活躍 SKU</div><div class="pl-m-val">${fmtInt(r.activeSku)}</div></div>
          <div><div class="pl-m-label">年化 Sales</div><div class="pl-m-val">${fmtM(r.annSales)} <span class="muted" style="font-size:11px;">(${fmtPct(r.salesShare)})</span></div></div>
          <div><div class="pl-m-label">年化 GP$</div><div class="pl-m-val">${fmtM(r.annGp)} <span class="muted" style="font-size:11px;">(${fmtPct(r.gpShare)})</span></div></div>
          <div><div class="pl-m-label">毛利率 GP%</div><div class="pl-m-val" style="color:${(r.gpPct || 0) > 0.5 ? 'var(--success)' : 'var(--ink)'};">${fmtPct(r.gpPct)}</div></div>
          <div><div class="pl-m-label">全線存貨成本</div><div class="pl-m-val">${fmtM(r.stockCost)}</div></div>
          <div><div class="pl-m-label">長尾佔活躍 %</div><div class="pl-m-val">${fmtPct(r.longTailShare)}</div></div>
        </div>
      </div>`,
      )
      .join('');
  }

  function renderCateRanges(rows) {
    const maxActive = Math.max(1, ...rows.map((c) => c.activeSku || 0));
    $('cate_range_list').innerHTML = rows
      .map((c) => {
        const minP = ((c.idealMin || 0) / maxActive) * 100;
        const maxP = ((c.idealMax || 0) / maxActive) * 100;
        const actP = ((c.activeSku || 0) / maxActive) * 100;
        const isSel = state.selectedCate === c.mch1;
        return `
        <div class="cate-bar-row ${isSel ? 'selected' : ''}" data-select-cate="${esc(c.mch1)}">
          <div>
            <div class="fw-700" style="color:var(--ink);font-size:12.5px;">${esc(c.mch1)}</div>
            <div class="muted num" style="font-size:11px;">活躍 ${fmtInt(c.activeSku)} · 理想 ${fmtInt(c.idealMin)}–${fmtInt(c.idealMax)}</div>
          </div>
          <div class="range-track">
            <div class="range-actual" style="width:${Math.min(actP, maxP).toFixed(1)}%"></div>
            ${actP > maxP ? `<div class="range-excess" style="left:${maxP.toFixed(1)}%;width:${(actP - maxP).toFixed(1)}%"></div>` : ''}
            <div class="range-ideal" style="left:${minP.toFixed(1)}%;width:${Math.max(1.5, maxP - minP).toFixed(1)}%"></div>
          </div>
          <div class="text-right num"><span class="badge ${(c.cutCount || 0) > 200 ? 'b-danger' : (c.cutCount || 0) > 50 ? 'b-warning' : 'b-muted'}">精簡 ${fmtInt(c.cutCount)}</span></div>
          <div class="text-right num hide-sm">${fmtM(c.annSales)} <span class="muted" style="font-size:11px;">(${fmtPct(c.gpPct, 0)})</span></div>
          <div class="text-right hide-sm">${gmroiBadge(c.gmroi)}</div>
        </div>`;
      })
      .join('');
  }

  function renderMch2Table() {
    const list = state.overview?.summary?.mch2s || [];
    const q = ($('mch2_search').value || '').trim().toLowerCase();
    const filtered = list.filter((r) => {
      if (state.selectedCate && r.mch1 !== state.selectedCate) return false;
      if (q && !(r.mch2.toLowerCase().includes(q) || r.mch1.toLowerCase().includes(q))) return false;
      return true;
    });
    const rows = sortRows(filtered, 'mch2');
    $('mch2_tbody').innerHTML = rows
      .map(
        (r) => `
      <tr>
        <td class="muted" style="font-size:11.5px;">${esc(r.mch1)}</td>
        <td class="fw-600">${esc(r.mch2)}</td>
        <td class="text-right num">${fmtInt(r.activeSku)}</td>
        <td class="text-right num muted">${fmtInt(r.idealMin)}–${fmtInt(r.idealMax)}</td>
        <td class="text-right num fw-700" style="color:${(r.cutCount || 0) > 50 ? 'var(--danger)' : 'var(--body)'};">${fmtInt(r.cutCount)}</td>
        <td class="text-right num">${fmtPct(r.cutPct)}</td>
        <td class="text-right num">${fmtM(r.annSales)}</td>
        <td class="text-right num">${fmtPct(r.gpPct)}</td>
        <td class="text-right">${gmroiBadge(r.gmroi)}</td>
        <td class="text-right num">${fmtM(r.probStock)}</td>
        <td style="font-size:11.5px;color:var(--muted);max-width:220px;">${esc(r.advice)}</td>
      </tr>`,
      )
      .join('');
  }

  function renderSstTable(rawRows, adjRows) {
    const isAdj = state.sstMode === 'adj' && adjRows && adjRows.length > 0;
    const normalized = (isAdj ? adjRows : rawRows).map((r) => ({
      ...r,
      label: isAdj ? r.adjSst : r.sst,
      isTotal: !isAdj && r.sst === '總計',
    }));
    const sorted = sortRows(normalized, 'sst', (r) => r.isTotal);
    $('sst_tbody').innerHTML = sorted
      .map(
        (r) => `
      <tr class="${r.isTotal ? 'total-row' : isAdj ? 'clickable' : ''}" ${!r.isTotal && isAdj ? `data-jump-adjsst="${esc(r.label)}"` : ''}>
        <td class="fw-600">${esc(r.label)}</td>
        <td class="text-center">${r.isPl === '是' ? '<span class="badge b-brand">PL</span>' : '<span class="muted">—</span>'}</td>
        <td class="text-right num">${fmtInt(r.activeSku)}</td>
        <td class="text-right num">${fmtM(r.annSales)}</td>
        <td class="text-right num">${fmtPct(r.gpPct)}</td>
        <td class="text-right">${gmroiBadge(r.gmroi)}</td>
        <td class="text-right num">${fmtPct(r.longTailShare)}</td>
      </tr>`,
      )
      .join('');
  }

  function renderBuyerTable() {
    const list = state.overview?.summary?.buyers || [];
    const q = ($('buyer_search').value || '').trim().toLowerCase();
    const filtered = list.filter((b) => !q || b.buyer.toLowerCase().includes(q));
    const rows = sortRows(filtered, 'buyer');
    if (!rows.length) {
      $('buyer_tbody').innerHTML = '<tr><td colspan="11" class="text-center muted" style="padding:20px;">沒有 Buyer 資料</td></tr>';
      return;
    }
    $('buyer_tbody').innerHTML = rows
      .map(
        (b) => `
      <tr class="clickable" data-jump-buyer="${esc(b.buyer)}">
        <td class="fw-700" style="color:var(--ink);">${esc(b.buyer)}</td>
        <td class="text-right num">${fmtInt(b.activeSku)}</td>
        <td class="text-right num">${fmtInt(b.coreSku)}</td>
        <td class="text-right num">${fmtPct(b.longTailPct)}</td>
        <td class="text-right num"><span style="color:var(--danger);font-weight:700;">${fmtInt(b.p1)}</span> / <span style="color:var(--warning);font-weight:700;">${fmtInt(b.p2)}</span></td>
        <td class="text-right num">${fmtM(b.sales12m)}</td>
        <td class="text-right num">${fmtPct(b.gpPct)}</td>
        <td class="text-right num">${fmtM(b.stockCost)}</td>
        <td class="text-right">${gmroiBadge(b.gmroi)}</td>
        <td class="text-right num muted">${fmtGmroi(b.shopGmroi)}</td>
        <td class="text-right num">${fmtM(b.probStock)}</td>
      </tr>`,
      )
      .join('');
  }

  function renderOverlapTable(rows) {
    const sorted = sortRows(rows, 'overlap');
    $('overlap_tbody').innerHTML = sorted
      .map(
        (r) => `
      <tr>
        <td><div class="fw-600">${esc(r.mch2)}</div><div class="muted" style="font-size:11px;">${esc(r.func)}</div></td>
        <td class="fw-600">${esc(r.band)}</td>
        <td class="text-right num">${fmtInt(r.activeSku)}</td>
        <td class="text-right num" style="color:${(r.longTailPct || 0) > 0.35 ? 'var(--danger)' : 'var(--body)'};font-weight:600;">${fmtPct(r.longTailPct)}</td>
        <td class="text-right">${gmroiBadge(r.gmroi)}</td>
        <td style="font-size:11.5px;">${esc(r.status)}</td>
      </tr>`,
      )
      .join('');
  }

  function renderProblems(rows) {
    const list = rows.filter((p) => !p.level.includes('總計') && !p.level.includes('不計'));
    $('prob_grid').innerHTML = list
      .map(
        (p) => `
      <div class="prob-card" data-jump-prob="${esc(p.level)}">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
          ${probBadge(p.level)}
          <span class="muted num" style="font-size:11.5px;">平均分 ${p.avgScore ?? '—'}</span>
        </div>
        <div style="font-size:22px;font-weight:800;color:var(--ink);" class="num">${fmtInt(p.sku)} <span style="font-size:12px;font-weight:600;color:var(--muted);">SKU</span></div>
        <div style="font-size:12px;color:var(--body);margin-top:6px;" class="num">
          全線存貨：<strong>${fmtM(p.stockCost)}</strong>（${fmtPct(p.stockShare)}）<br/>
          全線 GMROI：<strong>${fmtGmroi(p.gmroi)}</strong> · 在途 <strong>${fmtInt(p.poQty)}</strong> 件
        </div>
        <div style="font-size:11px;color:var(--muted);margin-top:8px;border-top:1px dashed var(--border);padding-top:6px;">${esc((p.desc || '').slice(0, 62))}${(p.desc || '').length > 62 ? '…' : ''}</div>
      </div>`,
      )
      .join('');
  }

  function renderAlerts(rows) {
    const keyMap = {
      '🛑': '在途採購單',
      '🚨': '缺貨預警',
      '⚠️': '零銷售',
      '💸': '高折扣',
      '📦': '存貨嚴重積壓',
      '🔒': '倉庫鎖定',
    };
    const sorted = sortRows(rows, 'alerts', (a) => a.type.startsWith('總計'));
    $('alerts_tbody').innerHTML = sorted
      .map((a) => {
        const isTot = a.type.startsWith('總計');
        const fk = Object.entries(keyMap).find(([emoji]) => a.type.startsWith(emoji))?.[1] || '';
        return `
        <tr class="${isTot ? 'total-row' : 'clickable'}" ${!isTot && fk ? `data-jump-alert="${esc(fk)}"` : ''}>
          <td class="fw-700">${esc(a.type)}</td>
          <td style="font-size:11.5px;color:var(--muted);max-width:240px;">${esc(a.rule)}</td>
          <td class="text-right num fw-700">${fmtInt(a.sku)}</td>
          <td class="text-right num">${fmtM(a.stockCost)}</td>
          <td class="text-right num">${fmtInt(a.poQty)}</td>
          <td class="text-right num">${fmtInt(a.blockedQty)}</td>
          <td style="font-size:11.5px;color:var(--body);max-width:240px;">${esc(a.action)}</td>
        </tr>`;
      })
      .join('');
  }

  function renderQuality(rows) {
    $('quality_tbody').innerHTML = rows
      .map(
        (q) => `
      <tr>
        <td class="fw-600">${esc(q.item)}</td>
        <td class="text-right num fw-700">${fmtInt(q.sku)}</td>
        <td class="text-right num">${fmtPct(q.share)}</td>
        <td style="font-size:12px;color:var(--muted);">${esc(q.impact)}</td>
        <td style="font-size:12px;">${esc(q.action)}</td>
      </tr>`,
      )
      .join('');
  }

  function renderBrandTable() {
    const list = state.overview?.summary?.brands || [];
    const q = ($('brand_search').value || '').trim().toLowerCase();
    const filtered = list.filter((b) => !q || b.brand.toLowerCase().includes(q));
    const rows = sortRows(filtered, 'brand');
    $('brand_tbody').innerHTML = rows
      .map(
        (b) => `
      <tr class="clickable" data-brand-filter="${esc(b.brand.split(' - ')[0] || b.brand)}">
        <td class="fw-700" style="color:var(--ink);">${esc(b.brand)}</td>
        <td class="text-right num">${fmtInt(b.activeSku)}</td>
        <td class="text-right num">${fmtInt(b.coreSku)}</td>
        <td class="text-right num">${fmtPct(b.longTailPct)}</td>
        <td class="text-right num"><span style="color:var(--danger);font-weight:700;">${fmtInt(b.p1)}</span> / <span style="color:var(--warning);font-weight:700;">${fmtInt(b.p2)}</span></td>
        <td class="text-right num">${fmtM(b.annSales)}</td>
        <td class="text-right num">${fmtPct(b.gpPct)}</td>
        <td class="text-right">${gmroiBadge(b.gmroi)}</td>
        <td class="text-right num">${fmtM(b.probStock)}</td>
        <td class="text-right num">${fmtInt(b.poQty)}</td>
      </tr>`,
      )
      .join('');
  }

  function buildSkuQueryParams(includePaging = true) {
    const params = new URLSearchParams();
    if (state.selectedDate) params.set('date', state.selectedDate);
    const q = ($('sku_search').value || '').trim();
    if (q) params.set('q', q);
    if ($('sku_cate_filter').value) params.set('mch1', $('sku_cate_filter').value);
    if ($('sku_buyer_filter').value) params.set('buyer', $('sku_buyer_filter').value);
    if ($('sku_adjsst_filter').value) params.set('adjSst', $('sku_adjsst_filter').value);
    if ($('sku_prob_filter').value) params.set('probLevel', $('sku_prob_filter').value);
    if ($('sku_quad_filter').value) params.set('quadrant', $('sku_quad_filter').value);
    if ($('sku_tier_filter').value) params.set('tier', $('sku_tier_filter').value);
    if ($('sku_alert_filter').value) params.set('alert', $('sku_alert_filter').value);
    const skuSortVal = `${state.skuSortKey}_${state.skuSortDir}`;
    params.set('sort', skuSortVal);
    if (includePaging) {
      params.set('page', String(state.skuPage));
      params.set('pageSize', String(state.skuPageSize));
    }
    return params.toString();
  }

  async function loadSkus() {
    $('sku_tbody').innerHTML = '<tr><td colspan="11" class="text-center muted" style="padding:24px;">載入 SKU 明細中…</td></tr>';
    try {
      const data = await apiFetch(`/api/portal/exec/s27/skus?${buildSkuQueryParams(true)}`);
      state.skuTotal = data.total || 0;
      state.skuRows = data.rows || [];
      if (!data.hasDetails) {
        $('sku_count_subtitle').textContent = '此歷史期數僅保留彙總數據，SKU 明細已按留存週期歸檔';
        $('sku_tbody').innerHTML = '<tr><td colspan="11" class="text-center muted" style="padding:28px;">此歷史期數的逐條 SKU 明細已超過留存週期，請切換較近期數查閱明細。</td></tr>';
        $('sku_pager_info').textContent = '0 筆';
        $('btn_prev_page').disabled = true;
        $('btn_next_page').disabled = true;
        return;
      }
      const totalPages = Math.max(1, Math.ceil(state.skuTotal / state.skuPageSize));
      $('sku_count_subtitle').textContent = `符合條件：共 ${fmtInt(state.skuTotal)} 條 SKU（第 ${state.skuPage} / ${totalPages} 頁）`;
      $('sku_pager_info').textContent = `顯示第 ${state.skuTotal === 0 ? 0 : (state.skuPage - 1) * state.skuPageSize + 1}–${Math.min(state.skuPage * state.skuPageSize, state.skuTotal)} 條，共 ${fmtInt(state.skuTotal)} 條`;
      $('btn_prev_page').disabled = state.skuPage <= 1;
      $('btn_next_page').disabled = state.skuPage >= totalPages;

      if (!state.skuRows.length) {
        $('sku_tbody').innerHTML = '<tr><td colspan="11" class="text-center muted" style="padding:28px;">沒有符合條件的 SKU</td></tr>';
        return;
      }

      $('sku_tbody').innerHTML = state.skuRows
        .map(
          (s, idx) => `
        <tr class="clickable" data-sku-idx="${idx}">
          <td>
            <div class="fw-700 num" style="color:var(--brand);">${esc(s.sku)}</div>
            <div style="font-size:11.5px;max-width:220px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${esc(s.desc_text)}">${esc(s.desc_text)}</div>
          </td>
          <td>
            <div class="fw-600" style="font-size:12px;">${esc(s.brand)}</div>
            <div class="muted" style="font-size:11px;">${esc(s.buyer)}</div>
          </td>
          <td style="font-size:11.5px;">${esc((s.mch1 || '').split(' - ')[1] || s.mch1)}</td>
          <td><span class="badge b-muted">${esc(s.tier)}</span></td>
          <td>${probBadge(s.prob_level)}</td>
          <td class="text-right num">${fmtM(s.sales_12m)}</td>
          <td class="text-right num">${fmtPct(s.gp_pct)}</td>
          <td class="text-right num fw-600">${fmtM(s.stock_cost)}</td>
          <td class="text-right">${gmroiBadge(s.gmroi)}</td>
          <td class="text-right num">${s.po_qty ? fmtInt(s.po_qty) : '<span class="faint">0</span>'}</td>
          <td style="font-size:11.5px;max-width:210px;">
            <div>${esc(s.main_prob || '—')}</div>
            ${s.alert_tag ? `<div style="color:var(--danger);font-size:11px;margin-top:2px;">${esc(s.alert_tag)}</div>` : ''}
          </td>
        </tr>`,
        )
        .join('');
    } catch (e) {
      $('sku_tbody').innerHTML = `<tr><td colspan="11" class="text-center" style="color:var(--danger);padding:24px;">載入失敗：${esc(e.message)}</td></tr>`;
    }
  }

  function openSkuDrawer(idx) {
    const s = state.skuRows[idx];
    if (!s) return;
    const ex = s.extra_json || {};
    $('dr_sku_code').textContent = `${s.sku} · ${s.brand} · 期數 ${state.selectedDate}`;
    $('dr_sku_desc').textContent = s.desc_text;
    $('dr_sku_meta').textContent = `${s.mch1} / ${s.mch2} · Buyer: ${s.buyer} · 零售價 HK$${fmtInt(ex.price)} (${ex.band || '—'})`;
    $('dr_body').innerHTML = `
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;">
        ${probBadge(s.prob_level)}
        <span class="badge b-brand">${esc(s.tier)}</span>
        <span class="badge b-muted">${esc(s.quadrant)}</span>
        ${s.is_pl ? '<span class="badge b-success">Private Label</span>' : ''}
      </div>
      <div class="kv-grid num">
        <div class="kv-box"><div class="k">12M Net Sales</div><div class="v">${fmtM(s.sales_12m)}</div></div>
        <div class="kv-box"><div class="k">12M GP$ / 毛利率</div><div class="v">${fmtM(s.gp_12m)} <span class="muted" style="font-size:12px;">(${fmtPct(s.gp_pct)})</span></div></div>
        <div class="kv-box"><div class="k">全線 GMROI（含倉庫）</div><div class="v">${fmtGmroi(s.gmroi)}</div></div>
        <div class="kv-box"><div class="k">店舖 GMROI（對照）</div><div class="v">${fmtGmroi(s.shop_gmroi)}</div></div>
        <div class="kv-box"><div class="k">全線存貨成本（店 / 倉）</div><div class="v">${fmtM(s.stock_cost)}<div class="muted" style="font-size:11px;font-weight:500;">店 ${fmtM(ex.shopStock)} / 倉 ${fmtM(ex.whStock)}</div></div></div>
        <div class="kv-box"><div class="k">全線存貨件數 / 周轉日數</div><div class="v">${fmtInt(ex.stockQty)} 件 / ${fmtInt(s.turndays)} 日</div></div>
        <div class="kv-box"><div class="k">在途採購單 / 倉庫鎖定</div><div class="v" style="color:${s.po_qty > 0 ? 'var(--danger)' : 'var(--ink)'};">${fmtInt(s.po_qty)} / ${fmtInt(s.blocked_qty)} 件</div></div>
        <div class="kv-box"><div class="k">鋪貨店數 / 近 3M 趨勢</div><div class="v">${fmtInt(ex.carryShops)} 店 · <span style="font-size:12px;">${esc(ex.trend3m || '—')}</span></div></div>
      </div>
      <div style="background:var(--surface-soft);border:1px solid var(--border);border-radius:8px;padding:12px;margin-top:12px;">
        <div style="font-size:12px;font-weight:700;color:var(--ink);margin-bottom:6px;">診斷與行動建議</div>
        <div style="font-size:12.5px;margin-bottom:6px;"><strong>保留／精簡原因：</strong>${esc(ex.reason || '—')}</div>
        <div style="font-size:12.5px;margin-bottom:6px;"><strong>主要問題（分數 ${s.score ?? '—'}）：</strong>${esc(s.main_prob || '無')}</div>
        ${s.alert_tag ? `<div style="font-size:12.5px;margin-bottom:6px;color:var(--danger);"><strong>採購警示：</strong>${esc(s.alert_tag)}</div>` : ''}
        <div style="font-size:12.5px;color:var(--brand);font-weight:600;"><strong>建議行動：</strong>${esc(ex.advice || '維持監察')}</div>
      </div>
      <div style="font-size:11.5px;color:var(--muted);margin-top:10px;">
        供應商：${esc(ex.vendor || '—')} · Source Sub Type：${esc(ex.sst || '—')} · 狀態：${esc(ex.status || '—')}
      </div>`;
    $('drawer_backdrop').classList.add('open');
    $('sku_drawer').classList.add('open');
  }

  function closeDrawer() {
    $('drawer_backdrop').classList.remove('open');
    $('sku_drawer').classList.remove('open');
  }

  function closeLightbox() {
    $('img_lightbox').classList.remove('open');
  }

  function resetSkuFilters() {
    ['sku_search', 'sku_cate_filter', 'sku_buyer_filter', 'sku_adjsst_filter', 'sku_prob_filter', 'sku_quad_filter', 'sku_tier_filter', 'sku_alert_filter'].forEach(
      (id) => { $(id).value = ''; },
    );
    $('sku_sort').value = 'stock_desc';
    state.skuSortKey = 'stock';
    state.skuSortDir = 'desc';
    updateSortHeaders('sku', 'stock', 'desc');
    state.skuPage = 1;
  }

  function jumpToSkuFilter({ prob = '', quad = '', tier = '', alert = '', buyer = '', cate = '', adjSst = '', q = '' }) {
    resetSkuFilters();
    if (prob) $('sku_prob_filter').value = prob;
    if (quad) $('sku_quad_filter').value = quad;
    if (tier) $('sku_tier_filter').value = tier;
    if (alert) $('sku_alert_filter').value = alert;
    if (buyer) $('sku_buyer_filter').value = buyer;
    if (cate && $('sku_cate_filter')) $('sku_cate_filter').value = cate;
    if (adjSst) $('sku_adjsst_filter').value = adjSst;
    if (q) $('sku_search').value = q;
    switchTab('drilldown');
    void loadSkus();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  const DRIVER_BADGE = {
    gp_up: ['b-success', 'GP 實質提升'],
    gp_down: ['b-danger', 'GP 實質下滑'],
    wh_stock_down: ['b-info', '減倉拉升（分母減）'],
    wh_stock_up: ['b-warning', '倉庫入貨（分母增）'],
    shop_stock_down: ['b-info', '減店存拉升（分母減）'],
    shop_stock_up: ['b-warning', '店舖補貨（分母增）'],
  };

  function resolveAttrDriverBadge(r) {
    if ((r.driver === 'wh_stock_down' || r.driver === 'shop_stock_down') && r.gpEffect > 0 && r.gpEffect >= r.stockEffect * 0.25) {
      return ['b-success', '好賣＋減庫存'];
    }
    return DRIVER_BADGE[r.driver] || ['b-neutral', '變動'];
  }

  function fmtSignedM(v) {
    if (v == null) return '—';
    const n = Number(v);
    const sign = n > 0 ? '+' : n < 0 ? '-' : '';
    const abs = Math.abs(n);
    if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
    return `${sign}$${Math.round(abs).toLocaleString('en-US')}`;
  }

  function fmtSignedGmroi(v, d = 3) {
    if (v == null) return '—';
    const n = Number(v);
    const sign = n > 0 ? '+' : '';
    return `${sign}${n.toFixed(d)}×`;
  }

  async function loadGmroiAttribution({ preset = '' } = {}) {
    const strip = $('attr_summary_strip');
    const posBody = $('attr_pos_tbody');
    const negBody = $('attr_neg_tbody');
    if (!strip || !posBody || !negBody) return;

    const toEl = $('attr_to_date');
    const fromEl = $('attr_from_date');
    const params = new URLSearchParams();

    const toDate = state.selectedDate || toEl?.value || '';
    if (preset === '1w' && state.overview?.batches) {
      const detailDates = state.overview.batches.filter((b) => b.has_details).map((b) => b.report_date);
      const curTo = toDate || detailDates[0];
      const idx = detailDates.indexOf(curTo);
      if (curTo) params.set('to', curTo);
      if (idx >= 0 && detailDates[idx + 1]) params.set('from', detailDates[idx + 1]);
    } else if (preset === '1m') {
      if (toDate) params.set('to', toDate);
    } else {
      if (fromEl?.value) params.set('from', fromEl.value);
      if (toEl?.value) params.set('to', toEl.value);
    }

    const cate = $('attr_cate_filter')?.value || '';
    const buyer = $('attr_buyer_filter')?.value || '';
    const adjSst = $('attr_adjsst_filter')?.value || '';
    if (cate) params.set('mch1', cate);
    if (buyer) params.set('buyer', buyer);
    if (adjSst) params.set('adjSst', adjSst);
    params.set('limit', '25');

    try {
      const data = await apiFetch(`/api/portal/exec/s27/gmroi-attribution?${params.toString()}`);
      const dates = data.availableDates || [];
      if (fromEl && toEl && dates.length) {
        const optsHtml = dates.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join('');
        fromEl.innerHTML = optsHtml;
        toEl.innerHTML = optsHtml;
        if (data.fromDate) fromEl.value = data.fromDate;
        if (data.toDate) toEl.value = data.toDate;
      }

      if (!data.summary) {
        strip.innerHTML = '<div class="attr-kpi" style="grid-column:1/-1;"><div class="muted">至少需要兩期含 SKU 明細的報表才能進行雙期歸因比較。</div></div>';
        posBody.innerHTML = '<tr><td colspan="6" class="text-center muted">尚無資料</td></tr>';
        negBody.innerHTML = '<tr><td colspan="6" class="text-center muted">尚無資料</td></tr>';
        return;
      }

      const s = data.summary;
      const dShop = s.toShopStock - s.fromShopStock;
      const dWh = s.toWhStock - s.fromWhStock;
      const deltaCls = (s.deltaGmroi ?? 0) >= 0 ? 'attr-val-pos' : 'attr-val-neg';
      const gpCls = s.gpEffectTotal >= 0 ? 'attr-val-pos' : 'attr-val-neg';
      const stCls = s.stockEffectTotal >= 0 ? 'attr-val-pos' : 'attr-val-neg';

      const absTotal = Math.abs(s.gpEffectTotal) + Math.abs(s.stockEffectTotal);
      const stockShare = absTotal > 0 ? Math.abs(s.stockEffectTotal) / absTotal : 0;
      const hintTitle =
        stockShare >= 0.6
          ? '主要由存貨變動（分母）帶動'
          : 1 - stockShare >= 0.6
            ? '主要由 12M 毛利額（分子）帶動'
            : '毛利與存貨變動共同帶動';
      const hintSub =
        stockShare >= 0.6
          ? (s.deltaGmroi ?? 0) >= 0
            ? '非純靠毛利增長；若後續大貨補倉，GMROI 可能回吐'
            : '主要因大貨入倉／庫存增加推高分母所致'
          : 1 - stockShare >= 0.6
            ? '反映實質銷售與毛利結構變化；點擊 SKU 可鑽取明細'
            : '分子 (GP) 與分母 (存貨) 均有顯著貢獻；點擊 SKU 可鑽取';

      strip.innerHTML = `
        <div class="attr-kpi">
          <div class="attr-kpi-lbl">全線 GMROI 變動（${esc(s.fromDate)} → ${esc(s.toDate)}）</div>
          <div class="attr-kpi-val num">${fmtGmroi(s.fromGmroi)} → ${fmtGmroi(s.toGmroi)} <span class="${deltaCls}">(${fmtSignedGmroi(s.deltaGmroi, 2)})</span></div>
          <div class="attr-kpi-sub">對比 SKU ${fmtInt(s.skuCount)} 隻（新增 ${fmtInt(s.addedCount)} / 下架 ${fmtInt(s.removedCount)}）</div>
        </div>
        <div class="attr-kpi">
          <div class="attr-kpi-lbl">① 毛利額變動貢獻（分子）</div>
          <div class="attr-kpi-val num ${gpCls}">${fmtSignedGmroi(s.gpEffectTotal, 3)}</div>
          <div class="attr-kpi-sub">12M GP$：${fmtM(s.fromGp)} → ${fmtM(s.toGp)}（${fmtSignedM(s.deltaGp)}）</div>
        </div>
        <div class="attr-kpi">
          <div class="attr-kpi-lbl">② 存貨變動貢獻（分母）</div>
          <div class="attr-kpi-val num ${stCls}">${fmtSignedGmroi(s.stockEffectTotal, 3)}</div>
          <div class="attr-kpi-sub">總存貨 ${fmtSignedM(s.deltaStock)}（店舖 ${fmtSignedM(dShop)} · 倉庫 ${fmtSignedM(dWh)}）</div>
        </div>
        <div class="attr-kpi">
          <div class="attr-kpi-lbl">解讀提示</div>
          <div class="attr-kpi-val" style="font-size:13px;font-weight:700;">${hintTitle}</div>
          <div class="attr-kpi-sub">${hintSub}</div>
        </div>
      `;

      const renderRows = (rows, isPos) => {
        if (!rows.length) {
          return `<tr><td colspan="6" class="text-center muted">此區間無${isPos ? '正向拉升' : '負向拖累'} SKU</td></tr>`;
        }
        return rows
          .map((r) => {
            const [bCls, bTxt] = resolveAttrDriverBadge(r);
            const statusTag = r.status === 'added' ? ' <span class="badge b-info">新增</span>' : r.status === 'removed' ? ' <span class="badge b-neutral">下架</span>' : '';
            const cCls = r.contribution >= 0 ? 'attr-val-pos' : 'attr-val-neg';
            const unrecoveredTag =
              r.contribution > 0 && r.toGmroi != null && r.toGmroi < 1
                ? '<div class="attr-sub-line" style="color:var(--warning);font-weight:700;">仍 &lt; 1.00× 未回本</div>'
                : '';
            return `
              <tr>
                <td>
                  <a class="attr-sku-link" data-attr-sku="${esc(r.sku)}">${esc(r.sku)}</a>${statusTag}
                  <div class="attr-sub-line">${esc(r.brand)} · ${esc(r.desc_text).slice(0, 26)}</div>
                </td>
                <td>
                  <div>${esc(r.buyer || '—')}</div>
                  <div class="attr-sub-line">${esc(r.mch1 || '—')}</div>
                </td>
                <td class="text-right num">
                  <div>${fmtGmroi(r.fromGmroi)} → ${fmtGmroi(r.toGmroi)}</div>
                  ${unrecoveredTag}
                </td>
                <td class="text-right num ${r.deltaGp >= 0 ? 'attr-val-pos' : 'attr-val-neg'}">${fmtSignedM(r.deltaGp)}</td>
                <td class="text-right num">
                  <div>${fmtSignedM(r.deltaStock)}</div>
                  <div class="attr-sub-line">店 ${fmtSignedM(r.deltaShopStock)} · 倉 ${fmtSignedM(r.deltaWhStock)}</div>
                </td>
                <td class="text-right num">
                  <div class="${cCls}">${fmtSignedGmroi(r.contribution, 3)}</div>
                  <span class="badge ${bCls}" style="margin-top:2px;">${bTxt}</span>
                </td>
              </tr>`;
          })
          .join('');
      };

      posBody.innerHTML = renderRows(data.topPositive || [], true);
      negBody.innerHTML = renderRows(data.topNegative || [], false);
    } catch (err) {
      strip.innerHTML = `<div class="attr-kpi" style="grid-column:1/-1;color:var(--danger);">歸因分析載入失敗：${esc(err.message)}</div>`;
    }
  }

  // Wire all DOM events (zero inline JS)
  function bindEvents() {
    $('exec_login_form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('exec_login_btn');
      btn.disabled = true;
      $('exec_login_error').classList.add('hidden');
      try {
        const res = await apiFetch('/api/portal/exec/login', {
          method: 'POST',
          body: JSON.stringify({
            username: $('exec_username').value.trim(),
            password: $('exec_password').value.trim(),
          }),
        });
        showAppView(res.actor);
        const dateFromUrl = new URLSearchParams(window.location.search).get('date') || '';
        await loadInitialPortalData(dateFromUrl);
      } catch (err) {
        $('exec_login_error').textContent = err.message || '登入失敗';
        $('exec_login_error').classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });

    $('btn_logout').addEventListener('click', async () => {
      await apiFetch('/api/portal/exec/logout', { method: 'POST' }).catch(() => undefined);
      state.stockLoaded = false;
      state.zsReplyLoaded = false;
      state.overviewRendered = false;
      showLoginView();
    });

    $('attr_preset_btns').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-preset]');
      if (!btn) return;
      document.querySelectorAll('#attr_preset_btns .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      void loadGmroiAttribution({ preset: btn.dataset.preset });
    });

    ['attr_from_date', 'attr_to_date', 'attr_cate_filter', 'attr_buyer_filter', 'attr_adjsst_filter'].forEach((id) => {
      $(id).addEventListener('change', () => {
        if (id === 'attr_from_date' || id === 'attr_to_date') {
          document.querySelectorAll('#attr_preset_btns .seg-btn').forEach((b) => b.classList.remove('active'));
        }
        void loadGmroiAttribution();
      });
    });

    $('gmroi_attr_card').addEventListener('click', (e) => {
      const link = e.target.closest('[data-attr-sku]');
      if (!link) return;
      jumpToSkuFilter({ q: link.dataset.attrSku });
    });

    $('btn_print').addEventListener('click', () => window.print());

    $('week_selector').addEventListener('change', (e) => {
      void loadOverview(e.target.value);
    });

    $('btn_back_latest').addEventListener('click', () => {
      const latest = state.overview?.batches?.[0]?.report_date;
      if (latest) void loadOverview(latest);
    });

    $('main_tabs').addEventListener('click', (e) => {
      const gmroiBtn = e.target.closest('#btn_gmroi_menu');
      if (gmroiBtn) {
        e.stopPropagation();
        toggleGmroiMenu();
        return;
      }
      const btn = e.target.closest('[data-tab]');
      if (btn) switchTab(btn.dataset.tab);
    });

    $('gmroi_dropdown_menu')?.addEventListener('click', (e) => {
      const item = e.target.closest('[data-gmroi-tab]');
      if (!item) return;
      switchTab(item.dataset.gmroiTab);
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('#gmroi_dropdown_menu') && !e.target.closest('#btn_gmroi_menu')) {
        closeGmroiMenu();
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeGmroiMenu();
    });

    $('trend_metric_btns').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-metric]');
      if (!btn) return;
      state.trendMetric = btn.dataset.metric;
      document.querySelectorAll('#trend_metric_btns .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderTrendChart(state.overview?.trend || []);
    });

    $('trend_gmroi_dim_btns').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-dim]');
      if (!btn) return;
      state.trendGmroiDim = btn.dataset.dim;
      state.trendGmroiPick = '__TOP5__';
      document.querySelectorAll('#trend_gmroi_dim_btns .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderTrendChart(state.overview?.trend || []);
    });

    $('trend_gmroi_pick').addEventListener('change', (e) => {
      state.trendGmroiPick = e.target.value;
      renderTrendChart(state.overview?.trend || []);
    });

    $('quad_list').addEventListener('click', (e) => {
      const item = e.target.closest('[data-jump-quad]');
      if (item && item.dataset.jumpQuad) jumpToSkuFilter({ quad: item.dataset.jumpQuad });
    });

    $('retention_tbody').addEventListener('click', (e) => {
      const tr = e.target.closest('[data-jump-tier]');
      if (tr && tr.dataset.jumpTier) jumpToSkuFilter({ tier: tr.dataset.jumpTier });
    });

    $('cate_range_list').addEventListener('click', (e) => {
      const row = e.target.closest('[data-select-cate]');
      if (!row) return;
      const cate = row.dataset.selectCate;
      state.selectedCate = state.selectedCate === cate ? '' : cate;
      $('btn_clear_cate').classList.toggle('hidden', !state.selectedCate);
      $('mch2_subtitle').textContent = state.selectedCate ? `已篩選 Cate：${state.selectedCate}` : '顯示全部 MCH1 之 MCH2 明細';
      renderCateRanges((state.overview?.summary?.cates || []).filter((c) => c.mch1 !== '總計'));
      renderMch2Table();
    });

    $('btn_clear_cate').addEventListener('click', () => {
      state.selectedCate = '';
      $('btn_clear_cate').classList.add('hidden');
      $('mch2_subtitle').textContent = '顯示全部 MCH1 之 MCH2 明細';
      renderCateRanges((state.overview?.summary?.cates || []).filter((c) => c.mch1 !== '總計'));
      renderMch2Table();
    });

    $('mch2_search').addEventListener('input', renderMch2Table);
    $('mch2_sort').addEventListener('change', () => {
      const v = $('mch2_sort').value;
      state.tableSort.mch2 = v === 'gmroiAsc' ? { key: 'gmroi', dir: 'asc' } : { key: v, dir: 'desc' };
      updateSortHeaders('mch2', state.tableSort.mch2.key, state.tableSort.mch2.dir);
      renderMch2Table();
    });

    // Clickable column header sorting across all 7 tables
    document.addEventListener('click', (e) => {
      const th = e.target.closest('th.sortable[data-sort-tbl]');
      if (!th) return;
      const tbl = th.dataset.sortTbl;
      const key = th.dataset.sortKey;
      if (!tbl || !key) return;

      if (tbl === 'sku') {
        if (state.skuSortKey === key) {
          state.skuSortDir = state.skuSortDir === 'desc' ? 'asc' : 'desc';
        } else {
          state.skuSortKey = key;
          state.skuSortDir = ['sku', 'brand', 'mch1', 'tier', 'prob'].includes(key) ? 'asc' : 'desc';
        }
        updateSortHeaders('sku', state.skuSortKey, state.skuSortDir);
        const combo = `${state.skuSortKey}_${state.skuSortDir}`;
        if ([...$('sku_sort').options].some((o) => o.value === combo)) $('sku_sort').value = combo;
        state.skuPage = 1;
        void loadSkus();
        return;
      }

      const cur = state.tableSort[tbl];
      if (!cur) return;
      if (cur.key === key) {
        cur.dir = cur.dir === 'desc' ? 'asc' : 'desc';
      } else {
        cur.key = key;
        cur.dir = ['brand', 'mch1', 'mch2', 'sst', 'band', 'tier', 'type'].includes(key) ? 'asc' : 'desc';
      }
      updateSortHeaders(tbl, cur.key, cur.dir);

      const sum = state.overview?.summary;
      if (!sum) return;
      if (tbl === 'brand') renderBrandTable();
      else if (tbl === 'buyer') renderBuyerTable();
      else if (tbl === 'mch2') renderMch2Table();
      else if (tbl === 'sst') renderSstTable(sum.sstSummary || [], sum.adjSst || []);
      else if (tbl === 'overlap') renderOverlapTable(sum.overlaps || []);
      else if (tbl === 'retention') renderRetentionTable(sum.retention || []);
      else if (tbl === 'alerts') renderAlerts(sum.alerts || []);
    });

    $('sst_mode_btns').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-sst-mode]');
      if (!btn) return;
      state.sstMode = btn.dataset.sstMode;
      document.querySelectorAll('#sst_mode_btns .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      const sum = state.overview?.summary;
      if (sum) renderSstTable(sum.sstSummary || [], sum.adjSst || []);
    });

    $('bubble_dim_btns')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-dim]');
      if (!btn) return;
      state.bubbleDim = btn.dataset.dim;
      document.querySelectorAll('#bubble_dim_btns .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderBubbleChart();
    });

    $('dumbbell_dim_btns')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-dim]');
      if (!btn) return;
      state.dumbbellDim = btn.dataset.dim;
      document.querySelectorAll('#dumbbell_dim_btns .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderDumbbellChart();
    });

    $('dumbbell_sort_btns')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-sort]');
      if (!btn) return;
      state.dumbbellSort = btn.dataset.sort;
      document.querySelectorAll('#dumbbell_sort_btns .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderDumbbellChart();
    });

    $('health_dim_btns')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-dim]');
      if (!btn) return;
      state.healthDim = btn.dataset.dim;
      document.querySelectorAll('#health_dim_btns .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderStockHealthChart();
    });

    $('health_mode_btns')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mode]');
      if (!btn) return;
      state.healthMode = btn.dataset.mode;
      document.querySelectorAll('#health_mode_btns .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderStockHealthChart();
    });

    $('sst_tbody').addEventListener('click', (e) => {
      const tr = e.target.closest('[data-jump-adjsst]');
      if (tr && tr.dataset.jumpAdjsst) jumpToSkuFilter({ adjSst: tr.dataset.jumpAdjsst });
    });

    $('buyer_search').addEventListener('input', renderBuyerTable);
    $('buyer_tbody').addEventListener('click', (e) => {
      const tr = e.target.closest('[data-jump-buyer]');
      if (tr && tr.dataset.jumpBuyer) jumpToSkuFilter({ buyer: tr.dataset.jumpBuyer });
    });

    $('prob_grid').addEventListener('click', (e) => {
      const card = e.target.closest('[data-jump-prob]');
      if (card && card.dataset.jumpProb) jumpToSkuFilter({ prob: card.dataset.jumpProb });
    });

    $('alerts_tbody').addEventListener('click', (e) => {
      const tr = e.target.closest('[data-jump-alert]');
      if (tr && tr.dataset.jumpAlert) jumpToSkuFilter({ alert: tr.dataset.jumpAlert });
    });

    $('brand_search').addEventListener('input', renderBrandTable);
    $('brand_tbody').addEventListener('click', (e) => {
      const tr = e.target.closest('[data-brand-filter]');
      if (!tr) return;
      $('sku_search').value = tr.dataset.brandFilter;
      state.skuPage = 1;
      void loadSkus();
    });

    let searchTimer = null;
    $('sku_search').addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.skuPage = 1;
        void loadSkus();
      }, 280);
    });

    ['sku_cate_filter', 'sku_buyer_filter', 'sku_adjsst_filter', 'sku_prob_filter', 'sku_quad_filter', 'sku_tier_filter', 'sku_alert_filter'].forEach(
      (id) => {
        $(id).addEventListener('change', () => {
          state.skuPage = 1;
          void loadSkus();
        });
      },
    );

    $('sku_sort').addEventListener('change', () => {
      const val = $('sku_sort').value;
      const idx = val.lastIndexOf('_');
      if (idx > 0) {
        state.skuSortKey = val.slice(0, idx);
        state.skuSortDir = val.slice(idx + 1);
        updateSortHeaders('sku', state.skuSortKey, state.skuSortDir);
      }
      state.skuPage = 1;
      void loadSkus();
    });

    $('btn_reset_sku').addEventListener('click', () => {
      resetSkuFilters();
      void loadSkus();
    });

    $('btn_export_csv').addEventListener('click', () => {
      window.location.href = `/api/portal/exec/s27/skus/export?${buildSkuQueryParams(false)}`;
    });

    $('btn_prev_page').addEventListener('click', () => {
      if (state.skuPage > 1) {
        state.skuPage--;
        void loadSkus();
      }
    });

    $('btn_next_page').addEventListener('click', () => {
      const totalPages = Math.max(1, Math.ceil(state.skuTotal / state.skuPageSize));
      if (state.skuPage < totalPages) {
        state.skuPage++;
        void loadSkus();
      }
    });

    $('sku_tbody').addEventListener('click', (e) => {
      const tr = e.target.closest('[data-sku-idx]');
      if (tr) openSkuDrawer(Number(tr.dataset.skuIdx));
    });

    $('drawer_backdrop').addEventListener('click', closeDrawer);
    $('btn_close_drawer').addEventListener('click', closeDrawer);

    $('guide_nav').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-guide-filter]');
      if (!btn) return;
      const g = btn.dataset.guideFilter;
      document.querySelectorAll('#guide_nav .guide-pill').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('#panel-methodology .guide-section').forEach((sec) => {
        sec.classList.toggle('hidden', g !== 'all' && sec.dataset.guide !== g);
      });
    });

    document.addEventListener('click', (e) => {
      const jump = e.target.closest('[data-open-guide]');
      if (!jump) return;
      e.preventDefault();
      const targetGuide = jump.dataset.openGuide || 'all';
      switchTab('methodology');
      const pill = document.querySelector(`#guide_nav .guide-pill[data-guide-filter="${targetGuide}"]`)
        || document.querySelector('#guide_nav .guide-pill[data-guide-filter="all"]');
      if (pill) pill.click();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    document.querySelectorAll('[data-lightbox="true"]').forEach((fig) => {
      fig.addEventListener('click', () => {
        const img = fig.querySelector('img');
        const cap = fig.querySelector('.gmroi-fig-cap span');
        $('lb_img').src = img.src;
        $('lb_caption').textContent = cap ? cap.textContent : img.alt;
        $('img_lightbox').classList.add('open');
      });
    });

    $('img_lightbox').addEventListener('click', (e) => {
      if (e.target === $('img_lightbox')) closeLightbox();
    });

    initGmroiSafetySimulator();
    initS27ExtraSimulators();
    $('btn_close_lightbox').addEventListener('click', closeLightbox);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeLightbox();
        closeDrawer();
      }
    });

    // 店舖存貨 (I14) 分頁控制項
    $('exec_stk_bubble_mode')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mode]');
      if (!btn) return;
      state.stockBubbleMode = btn.dataset.mode || 'om';
      renderExecStockBubble();
    });
    $('exec_stk_bubble_om')?.addEventListener('change', () => {
      state.stockBubbleOm = $('exec_stk_bubble_om').value || '';
      renderExecStockBubble();
    });
    $('exec_stk_health_dim')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-dim]');
      if (!btn) return;
      state.stockHealthDim = btn.dataset.dim || 'om';
      document.querySelectorAll('#exec_stk_health_dim .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderExecStockHealth();
    });
    $('exec_stk_health_mode')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mode]');
      if (!btn) return;
      state.stockHealthMode = btn.dataset.mode || 'amount';
      document.querySelectorAll('#exec_stk_health_mode .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderExecStockHealth();
    });
    $('exec_stk_trend_metric')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-metric]');
      if (!btn) return;
      state.stockTrendMetric = btn.dataset.metric || 'ratio';
      document.querySelectorAll('#exec_stk_trend_metric .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderExecStockTrend();
    });
    $('exec_stk_trend_months')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-months]');
      if (!btn) return;
      const m = Number(btn.dataset.months);
      if (!Number.isFinite(m)) return;
      state.stockTrendMonths = m;
      document.querySelectorAll('#exec_stk_trend_months .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderExecStockTrend();
    });

    /* 90 日零銷售店舖回覆篩選與視角切換 */
    const reloadZrh = () => {
      state.zsReplyExpandedSku = null;
      state.zsReplyDetailCache.clear();
      void loadExecZsReplies();
    };
    $('zrh_range')?.addEventListener('change', (e) => {
      state.zsReplyRange = e.target.value || 'all';
      reloadZrh();
    });
    $('zrh_source')?.addEventListener('change', (e) => {
      state.zsReplySource = e.target.value || 'all';
      reloadZrh();
    });
    $('zrh_buyer')?.addEventListener('change', (e) => {
      state.zsReplyBuyer = e.target.value || '';
      reloadZrh();
    });
    $('zrh_sku_status')?.addEventListener('change', (e) => {
      state.zsReplySkuStatus = e.target.value || '';
      reloadZrh();
    });
    $('zrh_price_band')?.addEventListener('change', (e) => {
      state.zsReplyPriceBand = e.target.value || '';
      reloadZrh();
    });
    $('zrh_reason')?.addEventListener('change', (e) => {
      state.zsReplyReason = e.target.value || '';
      reloadZrh();
    });
    $('zrh_sort')?.addEventListener('change', (e) => {
      state.zsReplySort = e.target.value || 'count';
      void loadExecZsReplies();
    });
    let zrhSearchTimer = null;
    $('zrh_q')?.addEventListener('input', (e) => {
      state.zsReplyQ = e.target.value || '';
      if (zrhSearchTimer) clearTimeout(zrhSearchTimer);
      zrhSearchTimer = setTimeout(() => { reloadZrh(); }, 280);
    });
    $('zrh_btn_reset')?.addEventListener('click', () => {
      state.zsReplyRange = 'all';
      state.zsReplySource = 'all';
      state.zsReplyBuyer = '';
      state.zsReplySkuStatus = '';
      state.zsReplyPriceBand = '';
      state.zsReplyReason = '';
      state.zsReplyQ = '';
      state.zsReplySort = 'count';
      if ($('zrh_range')) $('zrh_range').value = 'all';
      if ($('zrh_source')) $('zrh_source').value = 'all';
      if ($('zrh_buyer')) $('zrh_buyer').value = '';
      if ($('zrh_sku_status')) $('zrh_sku_status').value = '';
      if ($('zrh_price_band')) $('zrh_price_band').value = '';
      if ($('zrh_reason')) $('zrh_reason').value = '';
      if ($('zrh_q')) $('zrh_q').value = '';
      if ($('zrh_sort')) $('zrh_sort').value = 'count';
      reloadZrh();
    });
    $('zrh_btn_refresh')?.addEventListener('click', () => {
      reloadZrh();
    });
    $('zrh_btn_export')?.addEventListener('click', () => {
      const qs = buildZrhQueryString();
      window.location.href = `/api/portal/exec/zero-sales/replies/export${qs ? `?${qs}` : ''}`;
    });
    $('zrh_view_btns')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-view]');
      if (!btn) return;
      state.zsReplyView = btn.dataset.view || 'sku';
      document.querySelectorAll('#zrh_view_btns .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderExecZsReplies();
    });
  }

  /* ==================== 店舖存貨與呆貨 (I14) ==================== */

  function stkNum(v) {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function stkNatureKey(val) {
    const raw = String(val ?? '').trim();
    const norm = raw.toLowerCase().replace(/[\s_-]+/g, ' ');
    if (['local', 'non tourist', 'nontourist', 'resident', '民生區', '本地客'].includes(norm)) return 'local';
    if (['mix', 'mixed', '混合區', '混合'].includes(norm)) return 'mix';
    if (['tourist', '遊客區'].includes(norm)) return 'tourist';
    return raw ? `nature:${raw}` : 'unassigned';
  }

  function stkShopName(row) {
    const code = String((row && row.site_code) || '').trim();
    const name = String((row && row.shop) || '').trim();
    if (!code || !name) return name;
    const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return name.replace(new RegExp(`^${escaped}(?=[\\s\\-–—:：|/]|$)[\\s\\-–—:：|/]*`, 'i'), '').trim() || name;
  }

  async function ensureExecStockLoaded() {
    if (state.stockLoaded || state.stockLoading) return;
    state.stockLoading = true;
    try {
      const summary = await apiFetch('/api/portal/exec/stock/summary');
      state.stockSummary = summary;
      const series = Array.isArray(summary?.series) ? summary.series : [];
      const latestDate = summary?.kpi?.report_date || (series.length ? series[series.length - 1].report_date : '');
      if (latestDate) {
        state.stockWeek = await apiFetch(`/api/portal/exec/stock/weeks/${encodeURIComponent(String(latestDate).slice(0, 10))}`);
      }
      state.stockLoaded = true;
      renderExecStockAll();
    } catch (err) {
      const grid = $('exec_stk_kpi_grid');
      if (grid) grid.innerHTML = `<div class="card"><div class="card-body text-danger">未能載入店舖存貨資料：${esc(err.message)}</div></div>`;
    } finally {
      state.stockLoading = false;
    }
  }

  function renderExecStockAll() {
    renderExecStockKpis();
    renderExecStockBubble();
    renderExecStockHealth();
    renderExecStockTrend();
    renderExecStockOmTable();
  }

  function renderExecStockKpis() {
    const grid = $('exec_stk_kpi_grid');
    if (!grid) return;
    const kpi = state.stockSummary?.kpi;
    const series = Array.isArray(state.stockSummary?.series) ? state.stockSummary.series : [];
    if (!kpi || !series.length) {
      grid.innerHTML = '<div class="card"><div class="card-body muted">尚未上載 I14「By Shop」存貨報表。</div></div>';
      return;
    }
    const prev = series.length > 1 ? series[series.length - 2] : null;
    const ptDelta = (val, lowerIsBetter = true) => {
      if (val == null) return '<span class="delta flat">首期基準</span>';
      const n = Number(val);
      if (Math.abs(n) < 0.005) return '<span class="delta flat">持平</span>';
      const isGood = lowerIsBetter ? n < 0 : n > 0;
      const arrow = n > 0 ? '▲' : '▼';
      return `<span class="delta ${isGood ? 'good' : 'bad'}">${arrow} ${Math.abs(n).toFixed(2)}pt</span>`;
    };
    const turnday = stkNum(state.stockWeek?.totals?.shop_turnday);
    const hasDItem = Boolean(kpi.has_d_item);
    const dRatio = stkNum(kpi.d_item_ratio);
    const dTurnday = stkNum(kpi.d_item_turnday);
    const ovsCarry = stkNum(kpi.ovs_carry_ratio);
    const prevOvsCarry = prev ? stkNum(prev.ovs_carry_ratio) : null;
    const ovsWow = kpi.ovs_carry_ratio_wow_delta_pt != null
      ? Number(kpi.ovs_carry_ratio_wow_delta_pt)
      : (ovsCarry != null && prevOvsCarry != null ? (ovsCarry - prevOvsCarry) * 100 : null);

    grid.innerHTML = [
      `<div class="kpi-card"><div class="kpi-label">全店存貨值 (SOH)</div><div class="kpi-val">${fmtM(kpi.total_soh)}</div><div class="kpi-foot"><span class="muted">${esc(String(kpi.report_date || '').slice(0, 10))} · ${fmtInt(kpi.store_count)} 店</span>${turnday != null ? `<span class="delta flat">Turnday ${Math.round(turnday)} 日</span>` : ''}</div></div>`,
      `<div class="kpi-card"><div class="kpi-label">不良存貨佔比 (0銷售)</div><div class="kpi-val">${fmtPct(kpi.ratio, 2)}</div><div class="kpi-foot"><span class="muted">金額 ${fmtM(kpi.total_excess)}</span>${ptDelta(kpi.wow_delta_pt, true)}</div></div>`,
      `<div class="kpi-card"><div class="kpi-label">不良 SKU ÷ 店內貨品</div><div class="kpi-val">${fmtPct(ovsCarry, 2)}</div><div class="kpi-foot"><span class="muted">${fmtInt(kpi.sku_count_0sale)} / ${fmtInt(kpi.total_sku_carry)} SKU</span>${ptDelta(ovsWow, true)}</div></div>`,
      `<div class="kpi-card"><div class="kpi-label">D item 佔比</div><div class="kpi-val">${hasDItem ? fmtPct(dRatio, 2) : '—'}</div><div class="kpi-foot"><span class="muted">${hasDItem ? `存貨 ${fmtM(kpi.total_d_item_value)}` : '本期未上載 D item'}</span>${hasDItem ? ptDelta(kpi.d_item_wow_delta_pt, true) : ''}</div></div>`,
      `<div class="kpi-card"><div class="kpi-label">D item 件數 / 周轉</div><div class="kpi-val">${hasDItem ? `${fmtInt(kpi.total_d_item_qty)} 件` : '—'}</div><div class="kpi-foot"><span class="muted">${hasDItem && dTurnday != null ? `Turnday ${Math.round(dTurnday)} 日` : '90D COGS 口徑'}</span></div></div>`,
      `<div class="kpi-card"><div class="kpi-label">RF SKU 合計（自動補貨）</div><div class="kpi-val">${fmtInt(kpi.total_rf_sku)}</div><div class="kpi-foot"><span class="muted">覆蓋 ${fmtInt(kpi.rf_store_count)}/${fmtInt(kpi.store_count)} 店</span>${kpi.rf_sku_delta != null ? `<span class="delta flat">${kpi.rf_sku_delta > 0 ? '+' : ''}${fmtInt(kpi.rf_sku_delta)}</span>` : ''}</div></div>`,
    ].join('');
  }

  function renderExecStockBubble() {
    const wrap = $('exec_stk_bubble_wrap');
    const legend = $('exec_stk_bubble_legend');
    const noteEl = $('exec_stk_bubble_note');
    const omSel = $('exec_stk_bubble_om');
    if (!wrap) return;
    const allRows = Array.isArray(state.stockWeek?.rows) ? state.stockWeek.rows : [];

    // 更新控制項狀態
    document.querySelectorAll('#exec_stk_bubble_mode .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === state.stockBubbleMode);
    });
    if (omSel) {
      const oms = [...new Set(allRows.map((r) => String(r.om || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'en'));
      if (!oms.includes(state.stockBubbleOm)) state.stockBubbleOm = '';
      omSel.innerHTML = '<option value="">全部 OM</option>' + oms.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join('');
      omSel.value = state.stockBubbleOm;
      omSel.classList.toggle('hidden', state.stockBubbleMode === 'om');
    }

    const validStores = allRows
      .map((row) => {
        const soh = stkNum(row.shop_stock_value);
        const ratio = stkNum(row.ratio);
        const turnday = stkNum(row.shop_turnday);
        const dailyCogs = stkNum(row.p90d_daily_cogs);
        if (soh == null || soh <= 0 || ratio == null || turnday == null || turnday <= 0) return null;
        return {
          site: String(row.site_code || ''),
          shop: stkShopName(row),
          om: String(row.om || '').trim() || '未設定 OM',
          rawOm: String(row.om || '').trim(),
          natureKey: stkNatureKey(row.shop_nature),
          soh,
          excess0: stkNum(row.deadstock_value) ?? 0,
          excessOver2: stkNum(row.excess_value_over2) ?? 0,
          ratioPct: ratio * 100,
          turnday,
          dailyCogs: dailyCogs != null && dailyCogs > 0 ? dailyCogs : soh / turnday,
          isNew: Boolean(row.is_new),
        };
      })
      .filter(Boolean);

    if (!validStores.length) {
      wrap.innerHTML = '<div class="muted text-center" style="padding:40px;">暫無有效的店舖周轉與不良存貨數據</div>';
      if (legend) legend.innerHTML = '';
      return;
    }

    const isOmMode = state.stockBubbleMode === 'om';
    const isTopBest = state.stockBubbleMode === 'top_best';
    const benchPool = !isOmMode && state.stockBubbleOm
      ? validStores.filter((d) => d.rawOm === state.stockBubbleOm)
      : validStores;

    const totalSoh = benchPool.reduce((s, d) => s + d.soh, 0);
    const totalExcess0 = benchPool.reduce((s, d) => s + d.excess0, 0);
    const totalDailyCogs = benchPool.reduce((s, d) => s + d.dailyCogs, 0);
    const benchRatioPct = totalSoh > 0 ? (totalExcess0 / totalSoh) * 100 : 10;
    const benchTurnday = totalDailyCogs > 0 ? totalSoh / totalDailyCogs : 90;

    const natureColors = { local: '#0f5c9c', mix: '#d97706', tourist: '#0f766e' };
    let items = [];
    if (isOmMode) {
      const omMap = new Map();
      validStores.forEach((s) => {
        let g = omMap.get(s.om);
        if (!g) {
          g = { kind: 'om', id: s.om, label: s.om, rawOm: s.rawOm, stores: 0, soh: 0, excess0: 0, excessOver2: 0, dailyCogs: 0 };
          omMap.set(s.om, g);
        }
        g.stores += 1;
        g.soh += s.soh;
        g.excess0 += s.excess0;
        g.excessOver2 += s.excessOver2;
        g.dailyCogs += s.dailyCogs;
      });
      items = [...omMap.values()]
        .map((g) => ({
          ...g,
          ratioPct: g.soh > 0 ? (g.excess0 / g.soh) * 100 : 0,
          turnday: g.dailyCogs > 0 ? g.soh / g.dailyCogs : 0,
        }))
        .map((g) => {
          const group = (g.turnday >= benchTurnday && g.ratioPct >= benchRatioPct) ? 'high' : (g.turnday < benchTurnday && g.ratioPct < benchRatioPct) ? 'good' : 'mid';
          return {
            ...g,
            group,
            color: group === 'high' ? '#b42318' : group === 'good' ? '#1e8449' : '#0f5c9c',
          };
        })
        .sort((a, b) => b.soh - a.soh);
    } else if (isTopBest) {
      const comp = benchPool.filter((d) => !d.isNew);
      const src = comp.length >= 4 ? comp : benchPool;
      const worst = src.slice().sort((a, b) => b.ratioPct - a.ratioPct).slice(0, 10);
      const worstSet = new Set(worst.map((d) => d.site));
      const best = src.filter((d) => !worstSet.has(d.site)).sort((a, b) => a.ratioPct - b.ratioPct).slice(0, 10);
      items = [
        ...worst.map((d) => ({ ...d, kind: 'store', id: d.site, label: d.site, tier: 'worst', group: 'worst', color: '#b42318' })),
        ...best.map((d) => ({ ...d, kind: 'store', id: d.site, label: d.site, tier: 'best', group: 'best', color: '#1e8449' })),
      ].sort((a, b) => b.soh - a.soh);
    } else {
      items = benchPool.map((d) => ({ ...d, kind: 'store', id: d.site, label: d.site, group: d.natureKey || 'other', color: natureColors[d.natureKey] || '#64748b' })).sort((a, b) => b.soh - a.soh);
    }

    const sortedTd = items.map((d) => d.turnday).sort((a, b) => a - b);
    const p95Td = sortedTd[Math.min(sortedTd.length - 1, Math.floor(sortedTd.length * 0.95))];
    const maxTdRaw = sortedTd[sortedTd.length - 1];
    const xMaxRaw = !isOmMode && maxTdRaw > p95Td * 2.2 ? Math.max(p95Td * 1.25, benchTurnday * 1.4) : maxTdRaw * 1.14;
    const xMax = Math.max(60, Math.ceil(xMaxRaw / 20) * 20);

    const sortedR = items.map((d) => d.ratioPct).sort((a, b) => a - b);
    const p95R = sortedR[Math.min(sortedR.length - 1, Math.floor(sortedR.length * 0.95))];
    const maxRRaw = sortedR[sortedR.length - 1];
    const yMaxRaw = !isOmMode && maxRRaw > p95R * 2.2 ? Math.max(p95R * 1.32, benchRatioPct * 1.5) : maxRRaw * 1.32;
    const yMax = Math.max(15, Math.ceil(yMaxRaw / 5) * 5);

    const W = 560;
    const H = 310;
    const padL = 46;
    const padR = 20;
    const padT = 26;
    const padB = 42;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const sx = (v) => padL + (Math.min(xMax, Math.max(0, v)) / xMax) * plotW;
    const sy = (v) => padT + plotH - (Math.min(yMax, Math.max(0, v)) / yMax) * plotH;
    const maxSoh = Math.max(1, ...items.map((d) => d.soh));
    const sr = (v) => (isOmMode ? 8 + Math.sqrt(v / maxSoh) * 16 : 5.5 + Math.sqrt(v / maxSoh) * 13.5);

    const bx = sx(benchTurnday);
    const by = sy(benchRatioPct);

    let svg = `<svg class="diag-svg exec-anim" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">`;
    svg += `<rect x="${bx.toFixed(1)}" y="${padT}" width="${Math.max(0, W - padR - bx).toFixed(1)}" height="${Math.max(0, by - padT).toFixed(1)}" fill="#fef2f2" opacity="0.65" />`;
    svg += `<rect x="${padL}" y="${by.toFixed(1)}" width="${Math.max(0, bx - padL).toFixed(1)}" height="${Math.max(0, H - padB - by).toFixed(1)}" fill="#f0fdf4" opacity="0.65" />`;

    for (let i = 0; i <= 4; i += 1) {
      const yv = (yMax * i) / 4;
      const y = sy(yv);
      svg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-width="1" />`;
      svg += `<text x="${padL - 7}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="10.5">${yv.toFixed(0)}%</text>`;
    }
    for (let i = 0; i <= 5; i += 1) {
      const xv = (xMax * i) / 5;
      const x = sx(xv);
      svg += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${H - padB}" stroke="#e2e8f0" stroke-width="1" />`;
      svg += `<text x="${x.toFixed(1)}" y="${H - padB + 16}" text-anchor="middle" fill="#64748b" font-size="10.5">${Math.round(xv)}日</text>`;
    }

    svg += `<line x1="${bx.toFixed(1)}" y1="${padT}" x2="${bx.toFixed(1)}" y2="${H - padB}" stroke="#475569" stroke-width="1.3" stroke-dasharray="4,4" opacity="0.75" />`;
    svg += `<line x1="${padL}" y1="${by.toFixed(1)}" x2="${W - padR}" y2="${by.toFixed(1)}" stroke="#475569" stroke-width="1.3" stroke-dasharray="4,4" opacity="0.75" />`;
    svg += `<text x="${bx.toFixed(1)}" y="${padT - 7}" text-anchor="middle" fill="#334155" font-size="10" font-weight="700">基準 ${Math.round(benchTurnday)}日</text>`;
    svg += `<text x="${W - padR - 4}" y="${Math.max(padT + 26, by - 5).toFixed(1)}" text-anchor="end" fill="#334155" font-size="10" font-weight="700">基準 ${benchRatioPct.toFixed(1)}%</text>`;

    svg += `<text x="${W - padR - 6}" y="${padT + 13}" text-anchor="end" fill="#b42318" font-size="9.5" font-weight="600" opacity="0.78">慢週轉＋高死貨（優先清貨）</text>`;
    svg += `<text x="${padL + 6}" y="${padT + 13}" text-anchor="start" fill="#b45309" font-size="9.5" font-weight="600" opacity="0.78">快週轉＋高死貨（清尾貨）</text>`;
    svg += `<text x="${W - padR - 6}" y="${H - padB - 6}" text-anchor="end" fill="#b45309" font-size="9.5" font-weight="600" opacity="0.78">慢週轉＋低死貨（存貨過多）</text>`;
    svg += `<text x="${padL + 6}" y="${H - padB - 6}" text-anchor="start" fill="#15803d" font-size="9.5" font-weight="600" opacity="0.78">健康模範區</text>`;

    const labeledIds = new Set();
    if (isOmMode || isTopBest || items.length <= 22) {
      items.forEach((d) => labeledIds.add(d.id));
    } else {
      items.filter((d) => d.turnday >= benchTurnday && d.ratioPct >= benchRatioPct).sort((a, b) => b.excess0 - a.excess0).slice(0, 5).forEach((d) => labeledIds.add(d.id));
      items.slice(0, 3).forEach((d) => labeledIds.add(d.id));
    }

    items.forEach((d, idx) => {
      const cx = sx(d.turnday);
      const cy = sy(d.ratioPct);
      const r = sr(d.soh);
      svg += `<g class="hover-hit" data-exec-stk-bubble="${idx}" data-bubble-id="${esc(d.id)}" data-group="${esc(d.group || '')}">`;
      svg += `<circle class="exec-bubble-dot" style="animation-delay:${Math.min(idx * 12, 200)}ms" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${d.color}" fill-opacity="0.24" stroke="${d.color}" stroke-width="1.8" />`;
      svg += '</g>';
    });

    const placed = [];
    items
      .map((d) => ({ d, cx: sx(d.turnday), cy: sy(d.ratioPct), r: sr(d.soh) }))
      .filter((p) => labeledIds.has(p.d.id))
      .sort((a, b) => a.cy - b.cy)
      .forEach((p) => {
        const aboveY = Math.max(padT + 14, p.cy - p.r - 4);
        const belowY = Math.min(H - padB - 4, p.cy + p.r + 11);
        const collides = (lx, ly) => placed.some((o) => Math.abs(o.x - lx) < 46 && Math.abs(o.y - ly) < 13);
        let ly = aboveY;
        if (collides(p.cx, aboveY) && !collides(p.cx, belowY)) ly = belowY;
        placed.push({ x: p.cx, y: ly });
        svg += `<text class="exec-bubble-lbl exec-fade-in" data-bubble-id="${esc(p.d.id)}" data-group="${esc(p.d.group || '')}" x="${p.cx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" fill="#0f172a" font-size="${isOmMode ? '10.5' : '9.5'}" font-weight="700" paint-order="stroke" stroke="#ffffff" stroke-width="3.2" stroke-linejoin="round" style="pointer-events:none">${esc(p.d.label)}</text>`;
      });

    svg += `<text x="${(padL + plotW / 2).toFixed(1)}" y="${H - 5}" text-anchor="middle" fill="#475569" font-size="11">Shop Turnday (90D COGS，週轉日數 · 愈左愈快)</text>`;
    svg += `<text x="13" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" fill="#475569" font-size="11" transform="rotate(-90 13 ${(padT + plotH / 2).toFixed(1)})">不良存貨佔比 (%)</text>`;
    svg += '</svg>';

    wrap.innerHTML = svg;
    if (legend) {
      legend.innerHTML = isOmMode
        ? '<button type="button" class="legend-item legend-btn" data-group="high"><span class="legend-swatch" style="background:#b42318"></span>高風險</button><button type="button" class="legend-item legend-btn" data-group="mid"><span class="legend-swatch" style="background:#0f5c9c"></span>單邊偏高</button><button type="button" class="legend-item legend-btn" data-group="good"><span class="legend-swatch" style="background:#1e8449"></span>健康模範</button>'
        : isTopBest
          ? '<button type="button" class="legend-item legend-btn" data-group="worst"><span class="legend-swatch" style="background:#b42318"></span>最差 Top 10</button><button type="button" class="legend-item legend-btn" data-group="best"><span class="legend-swatch" style="background:#1e8449"></span>最佳 Best 10</button>'
          : '<button type="button" class="legend-item legend-btn" data-group="local"><span class="legend-swatch" style="background:#0f5c9c"></span>民生區</button><button type="button" class="legend-item legend-btn" data-group="mix"><span class="legend-swatch" style="background:#d97706"></span>混合區</button><button type="button" class="legend-item legend-btn" data-group="tourist"><span class="legend-swatch" style="background:#0f766e"></span>遊客區</button>';
    }
    const stkBubbleSvg = wrap.querySelector('svg');
    clearAnimLater(stkBubbleSvg);
    bindGroupFocus(
      stkBubbleSvg,
      '[data-exec-stk-bubble]',
      (el) => {
        const bid = el.dataset.bubbleId;
        stkBubbleSvg?.querySelectorAll('.exec-bubble-lbl').forEach((lbl) => {
          lbl.classList.toggle('is-focused', lbl.dataset.bubbleId === bid);
        });
      },
      () => {
        stkBubbleSvg?.querySelectorAll('.exec-bubble-lbl').forEach((lbl) => lbl.classList.remove('is-focused'));
      },
    );
    if (legend && stkBubbleSvg) {
      legend.querySelectorAll('.legend-btn[data-group]').forEach((btn) => {
        const grp = btn.dataset.group;
        btn.addEventListener('mouseenter', () => {
          stkBubbleSvg.classList.add('has-focus');
          stkBubbleSvg.querySelectorAll('[data-exec-stk-bubble], .exec-bubble-lbl').forEach((node) => {
            node.classList.toggle('is-focused', node.dataset.group === grp);
          });
          btn.classList.add('is-active-hover');
        });
        btn.addEventListener('mouseleave', () => {
          stkBubbleSvg.classList.remove('has-focus');
          stkBubbleSvg.querySelectorAll('[data-exec-stk-bubble], .exec-bubble-lbl').forEach((node) => node.classList.remove('is-focused'));
          btn.classList.remove('is-active-hover');
        });
      });
    }
    if (noteEl) {
      const modeTip = isOmMode
        ? '目前以<strong>按 OM 加權</strong>顯示，點一下任何 OM 氣泡可深入查看該區最差 Top 10 / 最佳 Best 10 店舖。'
        : isTopBest
          ? '目前僅顯示<strong>不良佔比最差 Top 10</strong>（紅）與<strong>最佳 Best 10</strong>（綠），方便首尾對比。'
          : '目前顯示<strong>全部店舖</strong>（顏色區分民生／混合／遊客區），可點選右上角下拉選單篩選單一 OM。';
      noteEl.innerHTML = '💡 <strong>怎麼看這張圖：</strong><strong>愈靠左下愈健康</strong>（愈左＝賣得愈快、愈低＝死貨愈少）；<strong>虛線</strong>＝平均基準；<strong>氣泡愈大</strong>＝壓住的存貨金額愈多。'
        + '🔴 <strong>右上角</strong>（慢週轉＋高死貨）最急清貨；🟠 <strong>左上角</strong>宜清尾貨；🟠 <strong>右下角</strong>入貨過多；🟢 <strong>左下角</strong>最健康。<br>'
        + `${modeTip} <a href="#exec_stk_bubble_guide" class="chart-note-jump" data-open-guide="stock_bubble">📖 前往「口徑與規則說明」看圖解 →</a>`;
    }

    wrap.querySelectorAll('[data-exec-stk-bubble]').forEach((el) => {
      const d = items[Number(el.dataset.execStkBubble)];
      el.addEventListener('mousemove', (e) => {
        showChartTip(
          e,
          d.kind === 'om'
            ? `<div class="tip-title">OM ${esc(d.label)}（${d.stores} 店）</div><div>加權 Turnday：<strong>${Math.round(d.turnday)} 日</strong></div><div>不良存貨佔比：<strong>${d.ratioPct.toFixed(2)}%</strong>（${fmtM(d.excess0)}）</div><div>轄下 SOH：<strong>${fmtM(d.soh)}</strong></div><div class="tip-hint">點擊查看此 OM 轄下店舖 →</div>`
            : `<div class="tip-title">${esc(d.site)} ${esc(d.shop)}</div><div>OM：${esc(d.om)}</div><div>Turnday：<strong>${Math.round(d.turnday)} 日</strong></div><div>不良存貨佔比：<strong>${d.ratioPct.toFixed(2)}%</strong>（${fmtM(d.excess0)}）</div><div>SOH：<strong>${fmtM(d.soh)}</strong></div>`,
        );
      });
      el.addEventListener('mouseleave', hideChartTip);
      el.addEventListener('click', () => {
        hideChartTip();
        if (d.kind === 'om' && d.rawOm) {
          state.stockBubbleOm = d.rawOm;
          state.stockBubbleMode = 'top_best';
          renderExecStockBubble();
        }
      });
    });
  }

  function renderExecStockHealth() {
    const wrap = $('exec_stk_health_wrap');
    const legend = $('exec_stk_health_legend');
    if (!wrap) return;
    const allRows = Array.isArray(state.stockWeek?.rows) ? state.stockWeek.rows : [];
    if (!allRows.length) {
      wrap.innerHTML = '<div class="muted text-center" style="padding:40px;">暫無存貨健康結構數據</div>';
      if (legend) legend.innerHTML = '';
      return;
    }

    const addRow = (entry, row) => {
      const soh = stkNum(row.shop_stock_value);
      if (soh == null || soh <= 0) return;
      const zero = Math.max(0, stkNum(row.deadstock_value) ?? 0);
      const over2 = Math.max(0, stkNum(row.excess_value_over2) ?? 0);
      entry.stores += 1;
      entry.total += Math.max(soh, zero + over2);
      entry.healthy += Math.max(0, soh - zero - over2);
      entry.over2 += over2;
      entry.zero += zero;
    };

    let entries = [];
    if (state.stockHealthDim === 'nature') {
      const map = new Map();
      const labels = { local: '民生區', mix: '混合區', tourist: '遊客區' };
      allRows.forEach((row) => {
        const k = stkNatureKey(row.shop_nature);
        if (!map.has(k)) map.set(k, { label: labels[k] || '其他', stores: 0, total: 0, healthy: 0, over2: 0, zero: 0 });
        addRow(map.get(k), row);
      });
      entries = [...map.values()].filter((e) => e.total > 0);
    } else if (state.stockHealthDim === 'store') {
      entries = allRows
        .map((row) => {
          const e = { label: `${row.site_code || ''} ${stkShopName(row)}`.trim(), stores: 0, total: 0, healthy: 0, over2: 0, zero: 0 };
          addRow(e, row);
          return e;
        })
        .filter((e) => e.total > 0);
    } else {
      const map = new Map();
      allRows.forEach((row) => {
        const om = String(row.om || '').trim() || '未設定 OM';
        if (!map.has(om)) map.set(om, { label: om, stores: 0, total: 0, healthy: 0, over2: 0, zero: 0 });
        addRow(map.get(om), row);
      });
      entries = [...map.values()].filter((e) => e.total > 0);
    }

    const isPct = state.stockHealthMode === 'pct';
    entries.sort((a, b) => {
      if (isPct) {
        return ((b.over2 + b.zero) / b.total) - ((a.over2 + a.zero) / a.total);
      }
      if (state.stockHealthDim === 'store') return (b.over2 + b.zero) - (a.over2 + a.zero);
      return b.total - a.total;
    });
    if (state.stockHealthDim === 'store') entries = entries.slice(0, 12);

    const W = 560;
    const rowH = 29;
    const padL = state.stockHealthDim === 'store' ? 124 : 94;
    const padR = 72;
    const padT = 12;
    const padB = 16;
    const H = padT + entries.length * rowH + padB;
    const plotW = W - padL - padR;
    const maxTot = Math.max(1, ...entries.map((r) => r.total));
    const segDefs = [
      { key: 'healthy', label: '健康存貨', color: '#1e8449' },
      { key: 'over2', label: '過量慢銷 (>2×月銷)', color: '#d97706' },
      { key: 'zero', label: '90日0銷售死貨', color: '#b42318' },
    ];

    let svg = `<svg class="diag-svg exec-anim" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">`;
    entries.forEach((r, i) => {
      const y = padT + i * rowH + 5;
      const denom = isPct ? r.total : maxTot;
      let x = padL;
      svg += `<g class="hover-hit" data-exec-stk-hl="${i}">`;
      svg += `<text x="${padL - 8}" y="${y + 13}" text-anchor="end" fill="#1e293b" font-size="11.5" font-weight="600">${esc(shortLabel(r.label, 14))}</text>`;
      svg += `<g class="exec-bar-track" style="animation-delay:${i * 22}ms">`;
      segDefs.forEach((seg) => {
        const val = r[seg.key] || 0;
        if (val <= 0) return;
        const w = (val / denom) * plotW;
        svg += `<rect class="exec-seg" data-seg="${seg.key}" x="${x.toFixed(1)}" y="${y}" width="${Math.max(1.2, w).toFixed(1)}" height="18" fill="${seg.color}" fill-opacity="0.86" />`;
        x += w;
      });
      svg += '</g>';
      const warnPct = r.total > 0 ? ((r.over2 + r.zero) / r.total) * 100 : 0;
      const endLbl = isPct ? `異常 ${warnPct.toFixed(1)}%` : fmtM(r.total);
      svg += `<text class="exec-fade-in" x="${(x + 7).toFixed(1)}" y="${y + 13}" fill="${isPct && warnPct >= 30 ? '#b42318' : '#475569'}" font-size="11" font-weight="600">${esc(endLbl)}</text>`;
      svg += '</g>';
    });
    svg += '</svg>';
    wrap.innerHTML = svg;
    if (legend) {
      legend.innerHTML = segDefs.map((s) => `<button type="button" class="legend-item legend-btn" data-seg="${s.key}"><span class="legend-swatch" style="background:${s.color};height:9px;width:9px;border-radius:2px"></span>${s.label}</button>`).join('');
    }
    const stkHlSvg = wrap.querySelector('svg');
    clearAnimLater(stkHlSvg);
    bindGroupFocus(stkHlSvg, '[data-exec-stk-hl]');
    bindLegendFilter(legend, stkHlSvg, 'data-seg', '.exec-seg', { focusClass: 'has-seg-focus', itemClass: 'is-seg-focused' });
    wrap.querySelectorAll('[data-exec-stk-hl]').forEach((el) => {
      const r = entries[Number(el.dataset.execStkHl)];
      const pct = (v) => (r.total > 0 ? `${((v / r.total) * 100).toFixed(1)}%` : '0%');
      el.addEventListener('mousemove', (e) => {
        showChartTip(
          e,
          `<div class="tip-title">${esc(r.label)}（${r.stores} 店 · ${fmtM(r.total)}）</div>`
            + `<div>🟢 健康存貨：<strong>${fmtM(r.healthy)}</strong> (${pct(r.healthy)})</div>`
            + `<div>🟠 過量慢銷：<strong>${fmtM(r.over2)}</strong> (${pct(r.over2)})</div>`
            + `<div>🔴 90日0銷售：<strong>${fmtM(r.zero)}</strong> (${pct(r.zero)})</div>`,
        );
      });
      el.addEventListener('mouseleave', hideChartTip);
    });
  }

  function renderExecStockTrend() {
    const wrap = $('exec_stk_trend_wrap');
    const legend = $('exec_stk_trend_legend');
    const titleEl = $('exec_stk_trend_title');
    if (!wrap) return;
    const rawSeries = Array.isArray(state.stockSummary?.series) ? state.stockSummary.series.slice() : [];
    const series = rawSeries.filter((r) => r && r.report_date).sort((a, b) => String(a.report_date).localeCompare(String(b.report_date)));
    if (!series.length || !globalThis.ChartLite) {
      wrap.innerHTML = '<div class="muted text-center" style="padding:40px;">暫無存貨趨勢數據</div>';
      if (legend) legend.innerHTML = '';
      return;
    }

    const latest = String(series[series.length - 1].report_date).slice(0, 10);
    const d = new Date(`${latest}T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - state.stockTrendMonths);
    const cutoff = d.toISOString().slice(0, 10);
    const visible = series.filter((r) => String(r.report_date).slice(0, 10) >= cutoff);

    const defs = {
      ratio: { title: '全公司存貨核心指標趨勢（不良存貨 ÷ 店舖存貨）', name: '不良存貨佔比', color: '#0f5c9c', isRatio: true, pick: (r) => stkNum(r.ratio), filter: () => true },
      ovs_carry: { title: '全公司存貨核心指標趨勢（不良 SKU ÷ 店內貨品）', name: '不良 SKU ÷ Carry', color: '#0f766e', isRatio: true, pick: (r) => stkNum(r.ovs_carry_ratio), filter: () => true },
      d_item: { title: '全公司存貨核心指標趨勢（D item 存貨值 ÷ 全店存貨）', name: 'D item 佔比', color: '#d97706', isRatio: true, pick: (r) => stkNum(r.d_item_ratio), filter: (r) => Boolean(r.has_d_item) || stkNum(r.d_item_ratio) !== null },
      rf_count: { title: '全公司存貨核心指標趨勢（No. of RF SKU 自動補貨數）', name: 'RF SKU 合計', color: '#0f766e', isRatio: false, pick: (r) => stkNum(r.total_rf_sku), filter: () => true },
    };
    const def = defs[state.stockTrendMetric] || defs.ratio;
    if (titleEl) titleEl.textContent = def.title;

    // 只保留有該指標資料的期數（例如 D item 僅月結上載，避免中間週更沒有 D item 而把折線斷成孤立圓點）
    const points = visible.filter(def.filter).map((r) => ({ date: r.report_date, value: def.pick(r) }));
    const usable = points.filter((p) => p.value != null);
    if (usable.length < 2) {
      wrap.innerHTML = `<div class="muted text-center" style="padding:40px;">${def.name}目前有效期數不足 2 期，尚無法繪製折線圖</div>`;
      if (legend) legend.innerHTML = '';
      return;
    }

    let yRange = {};
    if (def.isRatio && typeof globalThis.ChartLite.niceRange === 'function') {
      const vals = usable.map((p) => p.value);
      const lo = Math.min(...vals);
      const hi = Math.max(...vals);
      if (lo > 0 && hi > lo) {
        const span = hi - lo;
        const r = globalThis.ChartLite.niceRange(Math.max(0, lo - span * 0.25), hi + Math.max(span * 0.25, hi * 0.002), 4);
        if (r.min > 0 && r.max > hi) yRange = { yMin: r.min, yMax: r.max };
      }
    }

    globalThis.ChartLite.renderLine(wrap, {
      series: [{ key: state.stockTrendMetric, label: def.name, color: def.color, points }],
      height: 230,
      yFormat: (v) => (def.isRatio ? `${(Number(v) * 100).toFixed(1)}%` : fmtInt(v)),
      tipFormat: (v) => (def.isRatio ? fmtPct(v, 2) : fmtInt(v)),
      valueLabels: state.stockTrendMetric === 'd_item',
      labelFormat: (v) => (def.isRatio ? fmtPct(v, 1) : fmtInt(v)),
      ariaLabel: `${def.name}趨勢`,
      ...yRange,
    });
    if (legend) {
      const zoomNote = yRange.yMin > 0 ? `（Y 軸由 ${fmtPct(yRange.yMin, 1)} 起）` : '';
      legend.innerHTML = `<span class="legend-item"><span class="legend-swatch" style="background:${def.color}"></span>${def.name}（最近 ${state.stockTrendMonths} 個月）${zoomNote}</span>`;
    }
  }

  function renderExecStockOmTable() {
    const tbody = $('exec_stk_om_tbody');
    const sub = $('exec_stk_om_sub');
    if (!tbody) return;
    const rows = Array.isArray(state.stockWeek?.rows) ? state.stockWeek.rows : [];
    const reportDate = String(state.stockWeek?.report_date || '').slice(0, 10);
    if (sub && reportDate) sub.textContent = `${reportDate} 期別 · 各 OM 轄下店舖加權比率，按不良存貨值佔比由高至低排序`;
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="muted text-center">暫無 OM 存貨資料</td></tr>';
      return;
    }

    const map = new Map();
    rows.forEach((row) => {
      const om = String(row.om || '').trim() || '未設定 OM';
      let g = map.get(om);
      if (!g) {
        g = { om, stores: 0, soh: 0, excess: 0, sku0: 0, carry: 0, dVal: 0, hasD: false, dailyCogs: 0 };
        map.set(om, g);
      }
      g.stores += 1;
      const soh = stkNum(row.shop_stock_value);
      const td = stkNum(row.shop_turnday);
      const dc = stkNum(row.p90d_daily_cogs);
      if (soh != null && soh > 0) {
        g.soh += soh;
        g.excess += stkNum(row.deadstock_value) ?? 0;
        const dv = stkNum(row.d_item_value);
        if (dv != null) { g.dVal += dv; g.hasD = true; }
        if (dc != null && dc > 0) g.dailyCogs += dc;
        else if (td != null && td > 0) g.dailyCogs += soh / td;
      }
      if (stkNum(row.sku_count_0sale) != null) g.sku0 += stkNum(row.sku_count_0sale);
      if (stkNum(row.sku_carry_count) != null && stkNum(row.sku_carry_count) > 0) g.carry += stkNum(row.sku_carry_count);
    });

    const list = [...map.values()]
      .map((g) => ({
        ...g,
        ratio: g.soh > 0 ? g.excess / g.soh : null,
        ovsCarry: g.carry > 0 ? g.sku0 / g.carry : null,
        dRatio: g.hasD && g.soh > 0 ? g.dVal / g.soh : null,
        turnday: g.dailyCogs > 0 ? g.soh / g.dailyCogs : null,
      }))
      .sort((a, b) => (b.ratio ?? -1) - (a.ratio ?? -1));

    tbody.innerHTML = list.map((g, i) => `<tr>
      <td class="num fw-700">#${i + 1}</td>
      <td class="fw-700">${esc(g.om)}</td>
      <td class="text-right num">${fmtInt(g.stores)}</td>
      <td class="text-right num">${fmtM(g.soh)}</td>
      <td class="text-right num">${fmtM(g.excess)}</td>
      <td class="text-right num fw-700" style="${(g.ratio ?? 0) >= 0.1 ? 'color:#b42318' : ''}">${fmtPct(g.ratio, 2)}</td>
      <td class="text-right num">${fmtPct(g.ovsCarry, 2)}</td>
      <td class="text-right num">${g.dRatio != null ? fmtPct(g.dRatio, 2) : '—'}</td>
      <td class="text-right num">${g.turnday != null ? `${Math.round(g.turnday)} 日` : '—'}</td>
    </tr>`).join('');
  }

  /* ==================== 90日零銷售：店舖回覆原因集中統計 ==================== */

  const ZRH_COLORS = {
    no_display: '#0f5c9c',
    in_warehouse: '#d97706',
    stolen: '#c0392b',
    seasonal: '#0d9488',
    price_promo: '#7c3aed',
    other: '#64748b',
  };
  const ZRH_FALLBACK_COLORS = ['#0f5c9c', '#d97706', '#c0392b', '#0d9488', '#7c3aed', '#64748b', '#0284c7', '#be185d'];

  function zrhColor(code, idx = 0) {
    if (ZRH_COLORS[code]) return ZRH_COLORS[code];
    return ZRH_FALLBACK_COLORS[idx % ZRH_FALLBACK_COLORS.length];
  }

  function zrhShortLabel(label) {
    return String(label || '—').replace(/^\d+\./, '').replace(/（須填補充）$/, '');
  }

  function buildZrhQueryString(includeSort = true) {
    const p = new URLSearchParams();
    if (state.zsReplyRange && state.zsReplyRange !== 'all') p.set('range', state.zsReplyRange);
    if (state.zsReplySource && state.zsReplySource !== 'all') p.set('source', state.zsReplySource);
    if (state.zsReplyBuyer) p.set('buyer', state.zsReplyBuyer);
    if (state.zsReplySkuStatus) p.set('skuStatus', state.zsReplySkuStatus);
    if (state.zsReplyPriceBand) p.set('priceBand', state.zsReplyPriceBand);
    if (state.zsReplyReason) p.set('reason', state.zsReplyReason);
    if (state.zsReplyQ.trim()) p.set('q', state.zsReplyQ.trim());
    if (includeSort && state.zsReplySort && state.zsReplySort !== 'count') p.set('sort', state.zsReplySort);
    return p.toString();
  }

  async function ensureExecZsRepliesLoaded() {
    if (state.zsReplyLoaded || state.zsReplyLoading) return;
    await loadExecZsReplies();
  }

  async function loadExecZsReplies() {
    state.zsReplyLoading = true;
    const errEl = $('zrh_error');
    if (errEl) { errEl.classList.add('hidden'); errEl.textContent = ''; }
    try {
      const qs = buildZrhQueryString(true);
      const data = await apiFetch(`/api/portal/exec/zero-sales/replies${qs ? `?${qs}` : ''}`);
      state.zsReplyData = data;
      state.zsReplyLoaded = true;
      const clearedStale = populateZrhDropdowns(
        data.buyer_options || [],
        data.reason_options || [],
        data.sku_status_options || [],
        data.price_band_options || [],
      );
      if (clearedStale) {
        const retryQs = buildZrhQueryString(true);
        const retryData = await apiFetch(`/api/portal/exec/zero-sales/replies${retryQs ? `?${retryQs}` : ''}`);
        state.zsReplyData = retryData;
        populateZrhDropdowns(
          retryData.buyer_options || [],
          retryData.reason_options || [],
          retryData.sku_status_options || [],
          retryData.price_band_options || [],
        );
      }
      renderExecZsReplies();
    } catch (err) {
      if (errEl) {
        errEl.textContent = err?.message || '載入零銷售店舖回覆統計失敗';
        errEl.classList.remove('hidden');
      }
      if ($('zrh_content')) {
        $('zrh_content').innerHTML = '<div class="zrh-empty">載入失敗，請按「重新整理」再試。</div>';
      }
    } finally {
      state.zsReplyLoading = false;
    }
  }

  function populateZrhDropdowns(buyers, reasons, skuStatuses = [], priceBands = []) {
    let clearedStale = false;
    const bSel = $('zrh_buyer');
    if (bSel) {
      const cur = state.zsReplyBuyer;
      bSel.innerHTML = ['<option value="">全部 Buyer</option>', ...buyers.map((b) => `<option value="${esc(b)}">${esc(b)}</option>`)].join('');
      bSel.value = cur;
      if (cur && bSel.value !== cur) {
        bSel.value = '';
        state.zsReplyBuyer = '';
        clearedStale = true;
      }
    }
    const stSel = $('zrh_sku_status');
    if (stSel) {
      const cur = state.zsReplySkuStatus;
      stSel.innerHTML = ['<option value="">全部狀態</option>', ...skuStatuses.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`)].join('');
      stSel.value = cur;
      if (cur && stSel.value !== cur) {
        stSel.value = '';
        state.zsReplySkuStatus = '';
        clearedStale = true;
      }
    }
    const pbSel = $('zrh_price_band');
    if (pbSel) {
      const cur = state.zsReplyPriceBand;
      pbSel.innerHTML = ['<option value="">全部價格帶</option>', ...priceBands.map((b) => `<option value="${esc(b)}">${esc(b)}</option>`)].join('');
      pbSel.value = cur;
      if (cur && pbSel.value !== cur) {
        pbSel.value = '';
        state.zsReplyPriceBand = '';
        clearedStale = true;
      }
    }
    const rSel = $('zrh_reason');
    if (rSel) {
      const cur = state.zsReplyReason;
      rSel.innerHTML = ['<option value="">全部原因</option>', ...reasons.map((r) => `<option value="${esc(r.code)}">${esc(r.label)}</option>`)].join('');
      rSel.value = cur;
      if (cur && rSel.value !== cur) {
        rSel.value = '';
        state.zsReplyReason = '';
        clearedStale = true;
      }
    }
    return clearedStale;
  }

  function renderExecZsReplies() {
    const d = state.zsReplyData;
    if (!d) return;
    const meta = d.meta || {};
    const kpi = d.kpi || {};
    const dist = [...(d.reason_distribution || [])].sort((a, b) => (b.count - a.count) || (b.pct - a.pct));
    const total = Number(kpi.total_replies || 0);

    const metaEl = $('zrh_meta');
    if (metaEl) {
      if (total > 0) {
        const rangeTxt = meta.from_week && meta.to_week
          ? (meta.from_week === meta.to_week ? meta.to_week : `${meta.from_week} 至 ${meta.to_week}`)
          : '—';
        const s27Meta = d.s27_meta || null;
        const s27Note = s27Meta
          ? `｜最新 S27 <strong>${esc(s27Meta.report_date)}</strong> 存貨快照（對上 ${fmtInt(s27Meta.matched)} / ${fmtInt(s27Meta.requested)} 款 SKU）`
          : '｜未上載 S27 或最新一期未保留明細，存貨／在途不顯示';
        metaEl.innerHTML = `統計範圍：<strong>${esc(rangeTxt)}</strong>（涵蓋 ${fmtInt(meta.week_count || 0)} 個週次，全系統共 ${fmtInt(meta.total_batches || 0)} 批）｜口徑：${meta.source === 'manual' ? '只計店舖自行回覆' : '全部已回覆（含自動套用）'}｜符合紀錄 <strong>${fmtInt(total)}</strong> 筆${s27Note}`;
      } else {
        metaEl.textContent = '目前篩選條件下沒有已回覆紀錄。';
      }
    }

    const kpiEl = $('zrh_kpi');
    if (kpiEl) {
      kpiEl.innerHTML = `
        <div class="kpi-card">
          <div class="kpi-label">累計已回覆筆數</div>
          <div class="kpi-value">${fmtInt(total)}</div>
          <div class="kpi-sub">${meta.source === 'manual' ? '已排除自動套用紀錄' : `其中 ${fmtInt(kpi.auto_filled_count || 0)} 筆為自動套用重複回覆`}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">涉及不同 SKU 數</div>
          <div class="kpi-value">${fmtInt(kpi.unique_skus || 0)}</div>
          <div class="kpi-sub">其中 ${fmtInt(kpi.frequent_skus || 0)} 款累計回覆 ≥ 3 次</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">最常見回覆原因</div>
          <div class="kpi-value" style="font-size:18px;padding-top:4px">${total ? esc(zrhShortLabel(kpi.top_reason_label)) : '—'}</div>
          <div class="kpi-sub">${total ? `${fmtInt(kpi.top_reason_count || 0)} 筆（佔 ${((kpi.top_reason_pct || 0) * 100).toFixed(1)}%）` : '—'}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">含「補充說明」回覆</div>
          <div class="kpi-value">${fmtInt(kpi.note_count || 0)}</div>
          <div class="kpi-sub">${total ? `佔總回覆 ${((kpi.note_pct || 0) * 100).toFixed(1)}% · 可直接檢視店舖文字` : '—'}</div>
        </div>`;
    }

    const barEl = $('zrh_stack_bar');
    if (barEl) {
      barEl.innerHTML = total > 0
        ? dist.filter((r) => r.count > 0).map((r, idx) => {
            const pct = (r.pct * 100).toFixed(2);
            const col = zrhColor(r.code, idx);
            return `<div class="zrh-stack-seg" style="width:${pct}%;background:${col}" title="${esc(r.label)}：${r.count} 筆 (${(r.pct * 100).toFixed(1)}%)" data-zrh-pick-reason="${esc(r.code)}"></div>`;
          }).join('')
        : '';
    }

    const legendEl = $('zrh_legend');
    if (legendEl) {
      legendEl.innerHTML = dist.map((r, idx) => {
        const col = zrhColor(r.code, idx);
        const active = state.zsReplyReason === r.code ? 'is-active' : '';
        return `<button type="button" class="zrh-legend-pill ${active}" data-zrh-pick-reason="${esc(r.code)}">
          <span class="zrh-dot" style="background:${col}"></span>
          <span>${esc(r.label)}</span>
          <span class="zrh-legend-cnt">${fmtInt(r.count)}</span>
          <span class="zrh-legend-pct">${(r.pct * 100).toFixed(1)}%</span>
        </button>`;
      }).join('');
    }

    document.querySelectorAll('[data-zrh-pick-reason]').forEach((el) => {
      el.addEventListener('click', () => {
        const code = el.dataset.zrhPickReason || '';
        state.zsReplyReason = state.zsReplyReason === code ? '' : code;
        if ($('zrh_reason')) $('zrh_reason').value = state.zsReplyReason;
        state.zsReplyExpandedSku = null;
        state.zsReplyDetailCache.clear();
        void loadExecZsReplies();
      });
    });

    const sortWrap = $('zrh_sort_wrap');
    if (sortWrap) sortWrap.style.display = state.zsReplyView === 'sku' ? 'flex' : 'none';

    const content = $('zrh_content');
    if (!content) return;
    if (!total) {
      content.innerHTML = '<div class="zrh-empty">找不到符合條件的店舖回覆，請放寬篩選或按「重設」。</div>';
      return;
    }

    if (state.zsReplyView === 'sku') renderZrhBySku(content, d.skus || [], Number(d.total_sku_count || 0));
    else if (state.zsReplyView === 'buyer') renderZrhByBuyer(content, d.by_buyer || []);
    else if (state.zsReplyView === 'status') renderZrhByStatus(content, d.by_status || []);
    else if (state.zsReplyView === 'reason') renderZrhByReason(content, d.by_reason || []);
    else renderZrhByStore(content, d.by_store || []);
  }

  function zrhSkuStatusBadge(status, source = '') {
    const raw = String(status || '').trim();
    if (!raw) return '';
    const norm = raw.toLowerCase();
    let cls = 'is-other';
    if (norm === 'active' || norm === 'a' || norm.startsWith('a -') || norm.startsWith('active')) cls = 'is-active';
    else if (norm.includes('discont') || norm.includes('delist') || norm.includes('inactive') || norm === 'd' || norm.startsWith('d -') || norm.includes('停售') || norm.includes('清貨')) cls = 'is-discontinue';
    else if (norm.includes('new') || norm.includes('season') || norm === 'n' || norm.startsWith('n -')) cls = 'is-new';
    const title = source === 's27'
      ? 'SKU Status（來自最新一期 S27）'
      : source === 'zero_sales'
        ? 'SKU Status（來自零銷售原表 Item Status）'
        : 'SKU Status';
    return `<span class="zrh-sku-status ${cls}" title="${esc(title)}">${esc(raw)}</span>`;
  }

  function zrhPriceTag(band, price) {
    const b = String(band || '').trim();
    const p = price != null && Number.isFinite(Number(price)) ? Number(price) : null;
    if (!b && p == null) return '';
    const pStr = p != null ? `$${Number.isInteger(p) ? fmtInt(p) : p.toFixed(1)}` : '';
    const text = b && pStr ? `${b} · ${pStr}` : (b || pStr);
    return `<span class="zrh-price-tag" title="S27 價格帶 / 零售價">${esc(text)}</span>`;
  }

  function zrhS27Cell(s27) {
    if (!s27) {
      return '<span class="zrh-s27-na">—</span><span class="zrh-s27-sub">S27 未對上</span>';
    }
    const stock = s27.stock_qty == null ? '<span class="zrh-s27-na">—</span>' : `<b>${fmtInt(s27.stock_qty)}</b>`;
    const po = s27.po_qty == null ? '<span class="zrh-s27-na">—</span>' : `<b class="${Number(s27.po_qty) > 0 ? 'is-alert' : ''}">${fmtInt(s27.po_qty)}</b>`;
    const flag = s27.flag ? `<span class="zrh-s27-flag is-${esc(s27.flag)}">${esc(s27.flag_label)}</span>` : '';
    return `<div class="zrh-s27-line"><span>存貨</span>${stock}<em>件</em></div>
            <div class="zrh-s27-line"><span>在途</span>${po}<em>件</em></div>
            ${flag}`;
  }

  function renderZrhBySku(container, skus, totalSkuCount) {
    if (!skus.length) {
      container.innerHTML = '<div class="zrh-empty">暫無 SKU 回覆紀錄。</div>';
      return;
    }
    const rowsHtml = skus.map((g, i) => {
      const topCol = zrhColor(g.top_reason_code, 0);
      const topPct = Math.round((g.top_reason_pct || 0) * 100);
      const consensus = g.consensus_flag
        ? '<span class="zrh-consensus-pill">多店同因 · 疑 SKU 問題</span>'
        : '';
      const miniSegs = (g.reasons || []).map((r, idx) =>
        `<div style="width:${(r.pct * 100).toFixed(1)}%;background:${zrhColor(r.code, idx)}" title="${esc(r.label)}：${r.count} 筆 (${Math.round(r.pct * 100)}%)"></div>`
      ).join('');
      const miniTags = (g.reasons || []).slice(0, 3).map((r, idx) =>
        `<span class="zrh-mini-tag"><span class="zrh-dot" style="background:${zrhColor(r.code, idx)}"></span>${esc(zrhShortLabel(r.label))} <b>${r.count}</b></span>`
      ).join('');
      const noteHtml = g.note_count > 0
        ? `<div class="zrh-note-snippet">「${esc(g.sample_note)}」</div><span class="zrh-note-count">共 ${fmtInt(g.note_count)} 則補充說明</span>`
        : '<span class="muted">—</span>';
      const isOpen = state.zsReplyExpandedSku === g.sku;

      let html = `
        <tr class="zrh-main-row ${isOpen ? 'is-open' : ''}" data-zrh-sku="${esc(g.sku)}">
          <td class="num fw-700">${i + 1}</td>
          <td>
            <span class="zrh-sku-code">${esc(g.sku)}</span>${g.brand ? `<span class="zrh-sku-brand">${esc(g.brand)}</span>` : ''}${zrhSkuStatusBadge(g.sku_status, g.sku_status_source)}
            <span class="zrh-sku-desc">${esc(g.desc || '—')}</span>
            <span class="zrh-sku-meta">${g.buyer ? `Buyer：${esc(g.buyer)}` : ''}${g.buyer && g.mch1 ? ' · ' : ''}${esc(g.mch1 || '')}${zrhPriceTag(g.price_band, g.retail_price)}</span>
          </td>
          <td>
            <div class="zrh-heat-num">${fmtInt(g.reply_count)} 次</div>
            <div class="zrh-heat-sub">${fmtInt(g.store_count)} 間店舖 · 跨 ${fmtInt(g.week_count)} 週</div>
          </td>
          <td class="zrh-s27-cell">${zrhS27Cell(g.s27)}</td>
          <td>
            <span class="zrh-reason-badge" style="background:${topCol}">${esc(zrhShortLabel(g.top_reason_label))}</span>
            <span class="zrh-reason-share">${fmtInt(g.top_reason_count)} / ${fmtInt(g.reply_count)} 筆（${topPct}%）</span>
            ${consensus}
          </td>
          <td>
            <div class="zrh-mini-bar">${miniSegs}</div>
            <div class="zrh-mini-tags">${miniTags}</div>
          </td>
          <td>${noteHtml}</td>
          <td class="text-right">
            <button type="button" class="btn btn-sm ${isOpen ? 'btn-primary' : ''}" data-zrh-toggle="${esc(g.sku)}">${isOpen ? '收合 ▲' : '明細 ▼'}</button>
          </td>
        </tr>`;

      if (isOpen) {
        const cached = state.zsReplyDetailCache.get(g.sku);
        html += `<tr class="zrh-detail-row"><td colspan="8">${renderZrhDetailInner(g, cached)}</td></tr>`;
      }
      return html;
    }).join('');

    const capNote = totalSkuCount > skus.length
      ? `<div class="muted" style="font-size:12px;margin-top:8px;">顯示前 ${fmtInt(skus.length)} 款（符合條件共 ${fmtInt(totalSkuCount)} 款 SKU，可收窄篩選或匯出 Excel 檢視全部）。</div>`
      : '';

    container.innerHTML = `
      <div class="tbl-wrap">
        <table class="zrh-table">
          <thead>
            <tr>
              <th>#</th>
              <th>SKU / 貨品資訊</th>
              <th>出現熱度<small>回覆次數 · 店數 · 週數</small></th>
              <th>最新 S27 貨況<small>全線存貨 · 在途 PO</small></th>
              <th>最主要原因<small>佔該 SKU 比例</small></th>
              <th>全歷史原因分佈</th>
              <th>代表性補充說明</th>
              <th></th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
      ${capNote}`;

    container.querySelectorAll('[data-zrh-sku]').forEach((tr) => {
      tr.addEventListener('click', () => {
        const sku = tr.dataset.zrhSku || '';
        if (!sku) return;
        if (state.zsReplyExpandedSku === sku) {
          state.zsReplyExpandedSku = null;
          renderExecZsReplies();
          return;
        }
        state.zsReplyExpandedSku = sku;
        renderExecZsReplies();
        if (!state.zsReplyDetailCache.has(sku)) {
          void loadZrhSkuDetail(sku);
        }
      });
    });
  }

  function renderZrhDetailInner(skuRow, cached) {
    if (!cached) {
      return '<div class="zrh-detail-panel muted">載入歷次店舖回覆明細中…</div>';
    }
    if (cached.error) {
      return `<div class="zrh-detail-panel" style="color:var(--danger)">${esc(cached.error)}</div>`;
    }
    const items = cached.items || [];
    const trs = items.map((it) => {
      const col = zrhColor(it.reason_code, 0);
      const srcTag = it.source === 'auto'
        ? `<span class="zrh-src-tag zrh-src-auto" title="${it.auto_filled_from_week ? `套用自 ${esc(it.auto_filled_from_week)}` : ''}">自動套用</span>`
        : it.source === 'admin'
          ? '<span class="zrh-src-tag zrh-src-admin">管理員/OM代填</span>'
          : '<span class="zrh-src-tag zrh-src-manual">店舖自行回覆</span>';
      return `<tr>
        <td style="white-space:nowrap"><strong>${esc(it.week_label)}</strong></td>
        <td style="white-space:nowrap"><span class="zrh-sku-code">${esc(it.site_code)}</span> ${esc(it.shop_name)}</td>
        <td style="white-space:nowrap">${esc(it.om || '—')}</td>
        <td class="text-right num">${esc(it.stock_qty || '—')}</td>
        <td style="white-space:nowrap"><span class="zrh-dot" style="background:${col};margin-right:5px"></span>${esc(it.reason_label)}</td>
        <td style="white-space:normal;max-width:340px">${it.reason_note ? esc(it.reason_note) : '<span class="muted">—</span>'}</td>
        <td>${srcTag}</td>
      </tr>`;
    }).join('');

    const s27 = cached.s27 || null;
    const s27Stock = s27 && s27.stock_qty != null ? `${fmtInt(s27.stock_qty)} 件` : '—';
    const s27Po = s27 && s27.po_qty != null ? `${fmtInt(s27.po_qty)} 件` : '—';
    const s27Chips = s27
      ? `<span class="zrh-chip" title="最新一期 S27 報表的全公司快照，不是各店回覆當時的庫存">S27 ${esc(s27.report_date)}：全線存貨 ${s27Stock} · 在途 ${s27Po}</span>
         ${s27.flag ? `<span class="zrh-s27-flag is-${esc(s27.flag)}">${esc(s27.flag_label)}</span>` : ''}`
      : '';
    const statusChip = zrhSkuStatusBadge(cached.sku_status || skuRow.sku_status, cached.sku_status_source || skuRow.sku_status_source);
    const priceChip = zrhPriceTag(cached.price_band || skuRow.price_band, cached.retail_price ?? skuRow.retail_price);

    return `
      <div class="zrh-detail-panel">
        <div class="zrh-detail-head">
          <span class="zrh-detail-title">${esc(skuRow.sku)} · ${esc(skuRow.brand)} ${esc(skuRow.desc)} — 歷次店舖回覆紀錄（共 ${fmtInt(items.length)} 筆）</span>
          <div class="zrh-detail-chips">
            ${statusChip}
            ${priceChip}
            ${s27Chips}
            <span class="zrh-chip">涉及 ${fmtInt(cached.store_count || 0)} 間店舖</span>
            <span class="zrh-chip">跨越 ${fmtInt(cached.week_count || 0)} 個週次</span>
          </div>
        </div>
        <div class="tbl-wrap">
          <table>
            <thead>
              <tr>
                <th>週次</th><th>店舖</th><th>OM</th><th class="text-right">當時庫存</th><th>回覆原因</th><th>店舖補充說明</th><th>來源</th>
              </tr>
            </thead>
            <tbody>${trs}</tbody>
          </table>
        </div>
      </div>`;
  }

  async function loadZrhSkuDetail(sku) {
    try {
      const qs = buildZrhQueryString(false);
      const data = await apiFetch(`/api/portal/exec/zero-sales/replies/${encodeURIComponent(sku)}${qs ? `?${qs}` : ''}`);
      state.zsReplyDetailCache.set(sku, data);
    } catch (err) {
      state.zsReplyDetailCache.set(sku, { error: err?.message || '載入明細失敗' });
    }
    if (state.zsReplyExpandedSku === sku) {
      renderExecZsReplies();
    }
  }

  function renderZrhByBuyer(container, list) {
    if (!list.length) {
      container.innerHTML = '<div class="zrh-empty">暫無 Buyer 回覆紀錄。</div>';
      return;
    }
    const trs = list.map((g, i) => {
      const topCol = zrhColor(g.top_reason_code, 0);
      const miniSegs = (g.reasons || []).map((r, idx) =>
        `<div style="width:${(r.pct * 100).toFixed(1)}%;background:${zrhColor(r.code, idx)}" title="${esc(r.label)}：${r.count} 筆 (${Math.round(r.pct * 100)}%)"></div>`
      ).join('');
      const miniTags = (g.reasons || []).slice(0, 3).map((r, idx) =>
        `<span class="zrh-mini-tag"><span class="zrh-dot" style="background:${zrhColor(r.code, idx)}"></span>${esc(zrhShortLabel(r.label))} <b>${r.count}</b></span>`
      ).join('');
      const topSkusHtml = (g.top_skus || []).length
        ? g.top_skus.map((s) =>
            `<div style="font-size:11.5px;line-height:1.45;white-space:nowrap"><span class="zrh-sku-code">${esc(s.sku)}</span>${s.brand ? ` <span class="muted">${esc(s.brand)}</span>` : ''} <b>${fmtInt(s.count)}次</b></div>`
          ).join('')
        : '<span class="muted">—</span>';
      const canDrill = g.buyer && g.buyer !== '（未填 Buyer）';
      return `<tr>
        <td class="num fw-700">${i + 1}</td>
        <td class="fw-700" style="color:var(--ink);white-space:nowrap">${esc(g.buyer)}</td>
        <td class="text-right">
          <div class="zrh-heat-num">${fmtInt(g.reply_count)} 次</div>
          <div class="zrh-heat-sub">${fmtInt(g.store_count)} 間店舖</div>
        </td>
        <td class="text-right">
          <div class="num fw-700">${fmtInt(g.sku_count)}</div>
          <div class="zrh-heat-sub">高頻 ${fmtInt(g.frequent_sku_count)} 款</div>
        </td>
        <td>
          <span class="zrh-reason-badge" style="background:${topCol}">${esc(zrhShortLabel(g.top_reason_label))}</span>
          <span class="zrh-reason-share">${fmtInt(g.top_reason_count)} / ${fmtInt(g.reply_count)} 筆（${Math.round((g.top_reason_pct || 0) * 100)}%）</span>
        </td>
        <td>
          <div class="zrh-mini-bar">${miniSegs}</div>
          <div class="zrh-mini-tags">${miniTags}</div>
        </td>
        <td>${topSkusHtml}</td>
        <td class="text-right num">${fmtInt(g.note_count)}</td>
        <td class="text-right">
          ${canDrill ? `<button type="button" class="btn btn-sm" data-zrh-drill-buyer="${esc(g.buyer)}">檢視 SKU →</button>` : ''}
        </td>
      </tr>`;
    }).join('');
    container.innerHTML = `
      <div class="tbl-wrap">
        <table class="zrh-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Buyer</th>
              <th class="text-right">累計回覆<small>涉及店數</small></th>
              <th class="text-right">涉及 SKU<small>高頻 ≥3次</small></th>
              <th>最主要原因</th>
              <th>原因分佈</th>
              <th>Top 3 經常出現 SKU</th>
              <th class="text-right">含補充說明</th>
              <th></th>
            </tr>
          </thead>
          <tbody>${trs}</tbody>
        </table>
      </div>`;

    container.querySelectorAll('[data-zrh-drill-buyer]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const buyer = btn.dataset.zrhDrillBuyer || '';
        state.zsReplyBuyer = buyer;
        state.zsReplyView = 'sku';
        state.zsReplyExpandedSku = null;
        state.zsReplyDetailCache.clear();
        if ($('zrh_buyer')) $('zrh_buyer').value = buyer;
        document.querySelectorAll('#zrh_view_btns .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === 'sku'));
        void loadExecZsReplies();
      });
    });
  }

  function renderZrhByStatus(container, list) {
    if (!list.length) {
      container.innerHTML = '<div class="zrh-empty">暫無 SKU Status 回覆紀錄。</div>';
      return;
    }
    const trs = list.map((g, i) => {
      const topCol = zrhColor(g.top_reason_code, 0);
      const miniSegs = (g.reasons || []).map((r, idx) =>
        `<div style="width:${(r.pct * 100).toFixed(1)}%;background:${zrhColor(r.code, idx)}" title="${esc(r.label)}：${r.count} 筆 (${Math.round(r.pct * 100)}%)"></div>`
      ).join('');
      const miniTags = (g.reasons || []).slice(0, 3).map((r, idx) =>
        `<span class="zrh-mini-tag"><span class="zrh-dot" style="background:${zrhColor(r.code, idx)}"></span>${esc(zrhShortLabel(r.label))} <b>${r.count}</b></span>`
      ).join('');
      const topSkusHtml = (g.top_skus || []).length
        ? g.top_skus.map((s) =>
            `<div style="font-size:11.5px;line-height:1.45;white-space:nowrap"><span class="zrh-sku-code">${esc(s.sku)}</span>${s.brand ? ` <span class="muted">${esc(s.brand)}</span>` : ''} <b>${fmtInt(s.count)}次</b></div>`
          ).join('')
        : '<span class="muted">—</span>';
      const canDrill = g.sku_status && g.sku_status !== '（未有狀態）';
      const statusCell = canDrill
        ? zrhSkuStatusBadge(g.sku_status)
        : `<span class="muted">${esc(g.sku_status || '（未有狀態）')}</span>`;
      return `<tr>
        <td class="num fw-700">${i + 1}</td>
        <td style="white-space:nowrap">${statusCell}</td>
        <td class="text-right">
          <div class="zrh-heat-num">${fmtInt(g.reply_count)} 次</div>
          <div class="zrh-heat-sub">${fmtInt(g.store_count)} 間店舖</div>
        </td>
        <td class="text-right">
          <div class="num fw-700">${fmtInt(g.sku_count)}</div>
          <div class="zrh-heat-sub">高頻 ${fmtInt(g.frequent_sku_count)} 款</div>
        </td>
        <td>
          <span class="zrh-reason-badge" style="background:${topCol}">${esc(zrhShortLabel(g.top_reason_label))}</span>
          <span class="zrh-reason-share">${fmtInt(g.top_reason_count)} / ${fmtInt(g.reply_count)} 筆（${Math.round((g.top_reason_pct || 0) * 100)}%）</span>
        </td>
        <td>
          <div class="zrh-mini-bar">${miniSegs}</div>
          <div class="zrh-mini-tags">${miniTags}</div>
        </td>
        <td>${topSkusHtml}</td>
        <td class="text-right num">${fmtInt(g.note_count)}</td>
        <td class="text-right">
          ${canDrill ? `<button type="button" class="btn btn-sm" data-zrh-drill-status="${esc(g.sku_status)}">檢視 SKU →</button>` : ''}
        </td>
      </tr>`;
    }).join('');
    container.innerHTML = `
      <div class="tbl-wrap">
        <table class="zrh-table">
          <thead>
            <tr>
              <th>#</th>
              <th>SKU Status</th>
              <th class="text-right">累計回覆<small>涉及店數</small></th>
              <th class="text-right">涉及 SKU<small>高頻 ≥3次</small></th>
              <th>最主要原因</th>
              <th>原因分佈</th>
              <th>Top 3 經常出現 SKU</th>
              <th class="text-right">含補充說明</th>
              <th></th>
            </tr>
          </thead>
          <tbody>${trs}</tbody>
        </table>
      </div>`;

    container.querySelectorAll('[data-zrh-drill-status]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const st = btn.dataset.zrhDrillStatus || '';
        state.zsReplySkuStatus = st;
        state.zsReplyView = 'sku';
        state.zsReplyExpandedSku = null;
        state.zsReplyDetailCache.clear();
        if ($('zrh_sku_status')) $('zrh_sku_status').value = st;
        document.querySelectorAll('#zrh_view_btns .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === 'sku'));
        void loadExecZsReplies();
      });
    });
  }

  function renderZrhByReason(container, list) {
    const cards = list
      .filter((r) => !state.zsReplyReason || r.code === state.zsReplyReason)
      .map((r, idx) => {
        const col = zrhColor(r.code, idx);
        const topSkusHtml = (r.top_skus || []).length
          ? `<ul class="zrh-reason-top-list">${r.top_skus.map((s) => `
              <li>
                <span><span class="zrh-sku-code">${esc(s.sku)}</span> <span class="muted">${esc(s.brand)}</span></span>
                <span style="white-space:nowrap"><strong>${fmtInt(s.count)} 次</strong> <span class="muted">(${fmtInt(s.store_count)} 店)</span></span>
              </li>`).join('')}</ul>`
          : '<div class="muted" style="font-size:12px">此原因暫無紀錄</div>';
        const notesHtml = (r.recent_notes || []).length
          ? `<div class="zrh-reason-notes-box">
               <b>最新補充說明</b>
               ${r.recent_notes.map((n) => `<div>• <strong>${esc(n.site_code)}</strong>（${esc(n.week_label)} · ${esc(n.sku)}）：${esc(n.note)}</div>`).join('')}
             </div>`
          : '';
        return `
          <div class="zrh-reason-card" style="border-top-color:${col}">
            <div class="zrh-reason-card-head">
              <span class="zrh-reason-card-title">${esc(r.label)}</span>
              <span class="zrh-reason-card-stat">${fmtInt(r.count)} <small style="font-size:12px;font-weight:500;color:var(--muted)">(${(r.pct * 100).toFixed(1)}%)</small></span>
            </div>
            <div class="zrh-reason-card-sub">涉及 ${fmtInt(r.sku_count)} 款 SKU · ${fmtInt(r.store_count)} 間店舖</div>
            ${topSkusHtml}
            ${notesHtml}
          </div>`;
      }).join('');
    container.innerHTML = `<div class="zrh-reason-grid">${cards}</div>`;
  }

  function renderZrhByStore(container, list) {
    if (!list.length) {
      container.innerHTML = '<div class="zrh-empty">暫無店舖回覆紀錄。</div>';
      return;
    }
    const trs = list.map((g, i) => {
      const topCol = zrhColor(g.top_reason_code, 0);
      const miniSegs = (g.reasons || []).map((r, idx) =>
        `<div style="width:${(r.pct * 100).toFixed(1)}%;background:${zrhColor(r.code, idx)}" title="${esc(r.label)}：${r.count} 筆"></div>`
      ).join('');
      return `<tr>
        <td class="num fw-700">${i + 1}</td>
        <td><span class="zrh-sku-code">${esc(g.site_code)}</span></td>
        <td>${esc(g.shop_name)}</td>
        <td>${esc(g.om)}</td>
        <td class="text-right num fw-700">${fmtInt(g.reply_count)}</td>
        <td class="text-right num">${fmtInt(g.sku_count)}</td>
        <td><span class="zrh-reason-badge" style="background:${topCol}">${esc(zrhShortLabel(g.top_reason_label))}</span> <span class="muted" style="font-size:11.5px">${Math.round((g.top_reason_pct || 0) * 100)}%</span></td>
        <td><div class="zrh-mini-bar" style="margin:0">${miniSegs}</div></td>
        <td class="text-right num">${fmtInt(g.note_count)}</td>
        <td class="text-right num muted">${fmtInt(g.auto_count)}</td>
      </tr>`;
    }).join('');
    container.innerHTML = `
      <div class="tbl-wrap">
        <table class="zrh-table">
          <thead>
            <tr>
              <th>#</th><th>Site</th><th>店舖</th><th>OM</th>
              <th class="text-right">累計回覆</th>
              <th class="text-right">涉及 SKU</th>
              <th>最常選用原因</th>
              <th>原因分佈</th>
              <th class="text-right">含補充說明</th>
              <th class="text-right">自動套用</th>
            </tr>
          </thead>
          <tbody>${trs}</tbody>
        </table>
      </div>`;
  }

  /* ===== Interactive SVG Simulator: GMROI × Safety ===== */
  function initGmroiSafetySimulator() {
    const gpInput = $('gsg_sim_gp');
    const ssInput = $('gsg_sim_safety');
    const cycInput = $('gsg_sim_cycle');
    if (!gpInput || !ssInput || !cycInput) return;

    const PRESETS = {
      fast_ok: {
        gp: 15, cycle: 8, safety: 4,
        note: '在 15% GP 下，憑 D001 → 店舖僅需 2 日的優勢，將安全庫存控制在 4 日（全公司平均 12 日 DOS），即可創造 5.37× 的超高 GMROI，遠勝盲目囤積的高毛利慢流貨品。',
      },
      fast_over: {
        gp: 15, cycle: 8, safety: 27,
        note: '同樣是 15% GP 名牌快流，一旦盲目將 Safety 推高至 27 日（總 DOS 達 35 日，遠超 25.8 日紅線），分母大幅膨脹令 GMROI 急跌至 1.84×，且一旦轉弱減價極易虧損。',
      },
      high_ok: {
        gp: 45, cycle: 40, safety: 20,
        note: '高毛利慢流款採取「Min Display 最低陳列 ＋ D001 按需補貨」，將全公司平均 DOS 控制在 60 日（遠低於 119.5 日上限），即可穩健錄得 4.98× 高回報。',
      },
      high_over: {
        gp: 45, cycle: 60, safety: 120,
        note: '最常見的資金黑洞：因毛利率高（45% GP）而容忍過高 Safety，導致總 DOS 膨脹至 180 日，GMROI 跌穿 2.5× 底線至 1.66×，資金被嚴重鎖死。',
      },
    };
    const PRESET_KEYS = ['fast_ok', 'fast_over', 'high_ok', 'high_over'];
    let autoTimer = null;
    let autoIdx = 0;

    const setActivePreset = (key) => {
      document.querySelectorAll('#gsg_sim_presets .gsg-preset-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.simPreset === key);
      });
    };

    const stopAutoplay = () => {
      if (autoTimer) {
        clearInterval(autoTimer);
        autoTimer = null;
      }
      const playBtn = $('gsg_sim_autoplay');
      if (playBtn) {
        playBtn.classList.remove('is-playing');
        playBtn.setAttribute('aria-pressed', 'false');
        playBtn.textContent = '▶ 自動輪播 4 大情境';
      }
    };

    const renderSim = (customNote = '') => {
      const gp = Math.max(10, Math.min(55, Number(gpInput.value) || 15));
      const safety = Math.max(1, Math.min(120, Number(ssInput.value) || 4));
      const cycle = Math.max(4, Math.min(60, Number(cycInput.value) || 8));

      const dos = cycle + safety;
      const turns = 365 / dos;
      const gpRatio = gp / (100 - gp);
      const gmroi = gpRatio * turns;
      const profitPer100 = Math.round(gmroi * 100);
      const dosCap = (365 * gpRatio) / 2.5;
      const isOverCap = dos > dosCap;
      const isStrong = gmroi >= 2.5;
      const isCritical = gmroi < 1.8;

      // Update slider readouts
      $('gsg_lbl_gp').textContent = `${gp}%`;
      $('gsg_lbl_safety').textContent = `${safety} 日`;
      $('gsg_lbl_cycle').textContent = `${cycle} 日`;

      // Color theme based on GMROI health
      const accent = isStrong ? '#0e7490' : (isCritical ? '#dc2626' : '#d97706');
      const ssGrad = isStrong ? 'url(#gsgBarSafetyOk)' : (isCritical ? 'url(#gsgBarSafetyBad)' : 'url(#gsgBarSafetyWarn)');

      // Panel 1: Inventory tank (y = 68..214 => usable height = 144px, bottom y = 212)
      const maxScale = Math.max(dos, dosCap, 40) * 1.15;
      const pxPerDay = 140 / maxScale;
      const cycH = Math.max(4, cycle * pxPerDay);
      const ssH = Math.max(4, safety * pxPerDay);
      const cycY = 212 - cycH;
      const ssY = cycY - ssH;
      const capY = Math.max(72, Math.min(208, 212 - dosCap * pxPerDay));

      const barCyc = $('gsg_bar_cycle');
      const barSs = $('gsg_bar_safety');
      barCyc.setAttribute('y', cycY.toFixed(1));
      barCyc.setAttribute('height', cycH.toFixed(1));
      barSs.setAttribute('y', ssY.toFixed(1));
      barSs.setAttribute('height', ssH.toFixed(1));
      barSs.setAttribute('fill', ssGrad);

      $('gsg_cap_group').setAttribute('transform', `translate(0, ${capY.toFixed(1)})`);
      $('gsg_cap_text').textContent = `2.5×上限 ${dosCap.toFixed(1)}日`;
      $('gsg_leg_ss_box').setAttribute('fill', accent);
      $('gsg_txt_ss_days').textContent = `${safety} 日`;
      $('gsg_txt_ss_days').setAttribute('fill', accent);
      $('gsg_txt_cyc_days').textContent = `${cycle} 日`;

      const dosPill = $('gsg_dos_pill');
      const dosTxt = $('gsg_txt_total_dos');
      dosPill.setAttribute('fill', isOverCap ? '#fef2f2' : '#ecfeff');
      dosPill.setAttribute('stroke', isOverCap ? '#fca5a5' : '#67e8f9');
      dosTxt.setAttribute('fill', isOverCap ? '#b91c1c' : '#155e75');
      dosTxt.textContent = isOverCap
        ? `全公司平均 DOS：${dos} 日（超上限 ${(dos - dosCap).toFixed(1)} 日）`
        : `全公司平均 DOS：${dos} 日（安全達標）`;

      // Panel 2: Flow speed & formula readout
      const flowDur = Math.max(0.55, Math.min(4.2, 5.2 / Math.sqrt(Math.max(turns, 1)))).toFixed(2);
      const flowLine = $('gsg_flow_line');
      const cashLoop = $('gsg_cash_loop');
      flowLine.style.setProperty('--gsg-flow-dur', `${flowDur}s`);
      cashLoop.style.setProperty('--gsg-flow-dur', `${(Number(flowDur) * 1.5).toFixed(2)}s`);
      flowLine.setAttribute('stroke', accent);
      cashLoop.setAttribute('stroke', accent);
      $('gsg_flow_arrow').setAttribute('fill', accent);
      const cashArrow = $('gsg_cash_arrow');
      if (cashArrow) cashArrow.setAttribute('fill', accent);
      $('gsg_store_node').setAttribute('fill', accent);

      const speedTxt = $('gsg_txt_flow_speed');
      speedTxt.setAttribute('fill', accent);
      speedTxt.textContent = turns >= 15 ? '高速流轉' : (turns >= 6 ? '穩健流轉' : '周轉緩慢（積壓）');

      $('gsg_txt_formula_1').textContent = `GP% ÷ (1−GP%) ＝ ${gp}% ÷ ${100 - gp}% ＝ ${gpRatio.toFixed(3)}`;
      const f2 = $('gsg_txt_formula_2');
      f2.textContent = `年周轉率 ＝ 365 ÷ ${dos} 日 ＝ ${turns.toFixed(1)} 次`;
      f2.setAttribute('fill', accent);
      const f2Row = $('gsg_f2_row');
      if (f2Row) {
        f2Row.setAttribute('fill', isStrong ? '#ecfeff' : (isCritical ? '#fef2f2' : '#fffbeb'));
        f2Row.setAttribute('stroke', isStrong ? '#a5f3fc' : (isCritical ? '#fecaca' : '#fde68a'));
      }

      const turnsBadge = $('gsg_turns_badge');
      const turnsPill = $('gsg_txt_turns_pill');
      turnsBadge.setAttribute('fill', isStrong ? '#ecfeff' : (isCritical ? '#fef2f2' : '#fffbeb'));
      turnsBadge.setAttribute('stroke', isStrong ? '#67e8f9' : (isCritical ? '#fca5a5' : '#fcd34d'));
      turnsPill.setAttribute('fill', accent);
      turnsPill.textContent = `回籠現金 · 年周轉 ${turns.toFixed(1)} 次`;

      // Panel 3: Semi-circle gauge (length = 245.04, scale 0..6x)
      const ratio = Math.max(0, Math.min(1, gmroi / 6));
      const arcOffset = 245.04 * (1 - ratio);
      const needleDeg = -90 + ratio * 180;
      const gaugeArc = $('gsg_gauge_arc');
      gaugeArc.setAttribute('stroke-dashoffset', arcOffset.toFixed(1));
      gaugeArc.setAttribute('stroke', accent);
      $('gsg_gauge_needle').style.transform = `rotate(${needleDeg.toFixed(1)}deg)`;

      const bigVal = $('gsg_txt_gmroi_big');
      bigVal.textContent = `${gmroi.toFixed(2)}×`;
      bigVal.setAttribute('fill', accent);
      $('gsg_txt_profit_100').textContent = `每投入 $100 本金，全年賺取 $${profitPer100.toLocaleString('en-US')} 毛利`;

      const stBg = $('gsg_status_bg');
      const stTxt = $('gsg_txt_status');
      if (gmroi >= 3.5) {
        stBg.setAttribute('fill', '#dcfce7');
        stBg.setAttribute('stroke', '#86efac');
        stTxt.setAttribute('fill', '#166534');
        stTxt.textContent = '🟢 極佳回報：遠超 2.5× 目標';
      } else if (gmroi >= 2.5) {
        stBg.setAttribute('fill', '#ecfeff');
        stBg.setAttribute('stroke', '#67e8f9');
        stTxt.setAttribute('fill', '#155e75');
        stTxt.textContent = '🟢 健康達標：符合 2.5× 基準';
      } else if (gmroi >= 1.8) {
        stBg.setAttribute('fill', '#fef3c7');
        stBg.setAttribute('stroke', '#fcd34d');
        stTxt.setAttribute('fill', '#92400e');
        stTxt.textContent = '🟠 低於目標：須檢視 Safety 水位';
      } else {
        stBg.setAttribute('fill', '#fee2e2');
        stBg.setAttribute('stroke', '#fca5a5');
        stTxt.setAttribute('fill', '#991b1b');
        stTxt.textContent = '🔴 資金積壓警戒：急需收緊存貨';
      }

      // Diagnosis banner
      const diag = $('gsg_sim_diagnosis');
      diag.classList.toggle('is-warn', !isStrong && !isCritical);
      diag.classList.toggle('is-bad', isCritical);
      const ssShare = Math.round((safety / dos) * 100);
      const autoMsg = isOverCap
        ? `在 ${gp}% GP 下，2.5× GMROI 的最高容忍存貨上限為 ${dosCap.toFixed(1)} 日；現時 Safety（${safety} 日，佔總存貨 ${ssShare}%）已將總 DOS 推至 ${dos} 日，令 GMROI 降至 ${gmroi.toFixed(2)}×。建議將多餘 Safety 收回 D001 集中緩衝，或下調至 Min Display。`
        : `在 ${gp}% GP 下，現時總 DOS（${dos} 日，其中 Safety 佔 ${safety} 日）低於 2.5× 紅線上限（${dosCap.toFixed(1)} 日），全年周轉達 ${turns.toFixed(1)} 次，GMROI 達 ${gmroi.toFixed(2)}×（每 $100 本金年賺 $${profitPer100}）。`;
      diag.innerHTML = `<strong>即時診斷：</strong>${esc(customNote || autoMsg)}`;
    };

    const applyPreset = (key) => {
      const p = PRESETS[key];
      if (!p) return;
      gpInput.value = String(p.gp);
      cycInput.value = String(p.cycle);
      ssInput.value = String(p.safety);
      setActivePreset(key);
      renderSim(p.note);
    };

    $('gsg_sim_presets').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-sim-preset]');
      if (!btn) return;
      stopAutoplay();
      applyPreset(btn.dataset.simPreset);
    });

    [gpInput, ssInput, cycInput].forEach((inp) => {
      inp.addEventListener('input', () => {
        stopAutoplay();
        setActivePreset('');
        renderSim();
      });
    });

    const playBtn = $('gsg_sim_autoplay');
    if (playBtn) {
      playBtn.addEventListener('click', () => {
        if (autoTimer) {
          stopAutoplay();
          return;
        }
        playBtn.classList.add('is-playing');
        playBtn.setAttribute('aria-pressed', 'true');
        playBtn.textContent = '⏸ 暫停輪播演示';
        autoIdx = (autoIdx + 1) % PRESET_KEYS.length;
        applyPreset(PRESET_KEYS[autoIdx]);
        autoTimer = setInterval(() => {
          autoIdx = (autoIdx + 1) % PRESET_KEYS.length;
          applyPreset(PRESET_KEYS[autoIdx]);
        }, 4000);
      });
    }

    // Initial render
    applyPreset('fast_ok');
  }

  /* ===== Additional S27 Interactive SVG Tutorials (#1 Risk Pooling, #2 Blended GP, #3 P1-P3 Score, #4 Bubble Sandbox) ===== */
  function initS27ExtraSimulators() {
    // 1) Risk Pooling Simulator
    const rpN = $('sim_rpi_n');
    const rpU = $('sim_rpi_u');
    const rpSpike = $('sim_rp_spike');
    if (rpN && rpU) {
      const renderRp = () => {
        const n = Math.max(4, Math.min(50, Number(rpN.value) || 16));
        const u = Math.max(4, Math.min(24, Number(rpU.value) || 10));
        const spike = Boolean(rpSpike && rpSpike.checked);
        const sqrtN = Math.sqrt(n);
        const totalDisp = Math.round(n * u);
        const totalPool = Math.max(u, Math.round(sqrtN * u));
        const savedPcs = Math.max(0, totalDisp - totalPool);
        const savedPct = Math.round((1 - 1 / sqrtN) * 100);

        $('sim_rpl_n').textContent = `${n} 間`;
        $('sim_rpl_u').textContent = `${u} 件`;
        $('sim_rp_l_title').textContent = `分散派往 ${n} 間分店（各自預留 Safety）`;
        $('sim_rp_l_stat').textContent = `所需總 Safety ＝ ${totalDisp} 件（${sqrtN.toFixed(1)}× 倍）`;
        $('sim_rp_l_sub').textContent = spike
          ? '旺店突發需求即時缺貨（紅框），其餘弱店卻囤滿安全庫存'
          : '每店各自為戰，總存貨本金高達集中模式的數倍';
        $('sim_rp_save_pct').textContent = `${savedPct}%`;
        $('sim_rp_save_pcs').textContent = `少押 ${savedPcs} 件`;
        $('sim_rp_hub_sub').textContent = `集中緩衝：${totalPool} 件（1.0× 基準）`;
        $('sim_rp_r_stat').textContent = `集中總 Safety 僅需 ${totalPool} 件（較分散少 ${savedPct}%）`;

        const grid = $('sim_rp_store_grid');
        if (grid) {
          const shown = Math.min(n, 32);
          const cols = shown <= 8 ? shown : (shown <= 16 ? 8 : 11);
          const cellW = 24;
          const cellH = 18;
          const gapX = 6;
          const gapY = 7;
          const totalW = cols * cellW + (cols - 1) * gapX;
          const startX = 195 - totalW / 2;
          const rows = Math.ceil(shown / cols);
          const startY = rows <= 2 ? 64 : 52;
          let html = '';
          for (let i = 0; i < shown; i++) {
            const c = i % cols;
            const r = Math.floor(i / cols);
            const x = startX + c * (cellW + gapX);
            const y = startY + r * (cellH + gapY);
            const isSpikeStore = spike && (i === 0 || i === Math.floor(shown / 2));
            const fill = isSpikeStore ? '#dc2626' : '#fca5a5';
            const stroke = isSpikeStore ? '#7f1d1d' : '#ef4444';
            html += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${cellW}" height="${cellH}" rx="3" fill="${fill}" stroke="${stroke}" stroke-width="${isSpikeStore ? 1.8 : 1}"/>`;
            if (isSpikeStore) {
              html += `<text x="${(x + cellW / 2).toFixed(1)}" y="${(y + 12.5).toFixed(1)}" text-anchor="middle" font-size="8.5" font-weight="900" fill="#ffffff">缺</text>`;
            }
          }
          if (n > shown) {
            html += `<text x="195" y="142" text-anchor="middle" font-size="9" fill="#991b1b" font-weight="700">… 共 ${n} 間分店各自囤貨</text>`;
          }
          grid.innerHTML = html;
        }

        ['sim_rp_f1', 'sim_rp_f4'].forEach((id) => {
          const el = $(id);
          if (!el) return;
          el.setAttribute('stroke', spike ? '#0e7490' : '#64748b');
          el.setAttribute('stroke-width', spike ? '3.2' : '1.8');
          el.style.setProperty('--gsg-flow-dur', spike ? '0.65s' : '1.8s');
        });
        ['sim_rp_s1', 'sim_rp_s4'].forEach((id) => {
          const el = $(id);
          if (el) el.setAttribute('fill', spike ? '#0e7490' : '#475569');
        });
        $('sim_rp_s1t').textContent = spike ? '旺店 2日追補' : '正常 4–6日';
        $('sim_rp_s4t').textContent = spike ? '旺店 2日追補' : '正常 4–6日';
      };

      $('sim_rp_presets').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-rp-n]');
        if (!btn) return;
        rpN.value = btn.dataset.rpN;
        document.querySelectorAll('#sim_rp_presets .gsg-preset-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderRp();
      });
      [rpN, rpU].forEach((el) => el.addEventListener('input', () => {
        document.querySelectorAll('#sim_rp_presets .gsg-preset-btn').forEach((b) => b.classList.toggle('active', Number(b.dataset.rpN) === Number(rpN.value)));
        renderRp();
      }));
      if (rpSpike) rpSpike.addEventListener('change', renderRp);
      renderRp();
    }

    // 2) Blended GP% & Basket Attach Simulator
    const mixW = $('sim_mxi_w');
    const mixAtt = $('sim_mxi_att');
    if (mixW && mixAtt) {
      const MIX_PRESETS = {
        balanced: { w: 40, att: 30 },
        traffic: { w: 50, att: 35 },
        highonly: { w: 10, att: 10 },
      };
      const renderMix = () => {
        const wFast = Math.max(10, Math.min(70, Number(mixW.value) || 40));
        const wHigh = 100 - wFast;
        // Attach Rate 可以係 0%（唔計連帶）；唔可以用 `|| 30`，否則 0 會被當成 falsy 彈返 30%
        const attRaw = Number(mixAtt.value);
        const att = Math.max(0, Math.min(60, Number.isFinite(attRaw) ? attRaw : 30));
        const gpFast = 0.15;
        const gpHigh = 0.45;
        const blendedGp = wFast * gpFast + wHigh * gpHigh;

        const salesFast = 1000 * (wFast / 100);
        const salesHigh = 1000 * (wHigh / 100);
        const avgInvFast = (salesFast * (1 - gpFast)) / 12;
        const avgInvHigh = (salesHigh * (1 - gpHigh)) / 2.5;
        const totalAvgInv = avgInvFast + avgInvHigh;
        const totalGm = salesFast * gpFast + salesHigh * gpHigh;
        const baseGmroi = totalGm / totalAvgInv;

        const attachLiftGm = salesFast * (att / 100) * 0.65 * gpHigh;
        const effGmroi = (totalGm + attachLiftGm) / totalAvgInv;

        const capFastPct = Math.round((avgInvFast / totalAvgInv) * 100);
        const capHighPct = 100 - capFastPct;

        $('sim_mxl_w').textContent = `${wFast}%`;
        $('sim_mxl_att').textContent = `${att}%`;

        const sFastW = Math.max(36, 460 * (wFast / 100) - 2);
        const sHighW = Math.max(36, 460 - sFastW - 4);
        $('sim_mx_s_fast').setAttribute('width', sFastW.toFixed(1));
        $('sim_mx_s_fast_t').setAttribute('x', (180 + sFastW / 2).toFixed(1));
        $('sim_mx_s_fast_t').textContent = `快流 ${wFast}%`;
        $('sim_mx_s_high').setAttribute('x', (184 + sFastW).toFixed(1));
        $('sim_mx_s_high').setAttribute('width', sHighW.toFixed(1));
        $('sim_mx_s_high_t').setAttribute('x', (184 + sFastW + sHighW / 2).toFixed(1));
        $('sim_mx_s_high_t').textContent = `高毛利 ${wHigh}%`;
        $('sim_mx_bgp').textContent = `綜合 GP% ＝ ${blendedGp.toFixed(1)}%`;

        const cFastW = Math.max(32, 460 * (capFastPct / 100) - 2);
        const cHighW = Math.max(36, 460 - cFastW - 4);
        $('sim_mx_c_fast').setAttribute('width', cFastW.toFixed(1));
        $('sim_mx_c_fast_t').setAttribute('x', (180 + cFastW / 2).toFixed(1));
        $('sim_mx_c_fast_t').textContent = `${capFastPct}%`;
        $('sim_mx_c_high').setAttribute('x', (184 + cFastW).toFixed(1));
        $('sim_mx_c_high').setAttribute('width', cHighW.toFixed(1));
        $('sim_mx_c_high_t').setAttribute('x', (184 + cFastW + cHighW / 2).toFixed(1));
        $('sim_mx_c_high_t').textContent = `高毛利佔 ${capHighPct}% 靜態本金`;
        $('sim_mx_gmroi').textContent = `類別 GMROI ＝ ${baseGmroi.toFixed(2)}×`;

        $('sim_mx_attach_sub').textContent = att > 0
          ? `計入 ${att}% 顧客因快流進店而加購高毛利貨品後，類別實效資金回報由 ${baseGmroi.toFixed(2)}× 升至：`
          : `未計入連帶銷售（Attach Rate 0%），類別實效資金回報維持 ${baseGmroi.toFixed(2)}×：`;
        $('sim_mx_eff_gmroi').textContent = `實效 GMROI ＝ ${effGmroi.toFixed(2)}×`;
        $('sim_mix_diag').innerHTML = `<strong>即時結論：</strong>名牌快流貢獻 <strong>${wFast}%</strong> 銷售額，卻僅佔約 <strong>${capFastPct}%</strong> 靜態存貨本金；綜合毛利率維持在 <strong>${blendedGp.toFixed(1)}%</strong>，${att > 0
          ? `計入 ${att}% 連帶效應後實效 GMROI 達 <strong>${effGmroi.toFixed(2)}×</strong>`
          : `未計連帶效應時類別 GMROI 為 <strong>${effGmroi.toFixed(2)}×</strong>`}。`;
      };

      $('sim_mix_presets').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-mix-preset]');
        if (!btn) return;
        const p = MIX_PRESETS[btn.dataset.mixPreset];
        if (!p) return;
        mixW.value = String(p.w);
        mixAtt.value = String(p.att);
        document.querySelectorAll('#sim_mix_presets .gsg-preset-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderMix();
      });
      [mixW, mixAtt].forEach((el) => el.addEventListener('input', () => {
        document.querySelectorAll('#sim_mix_presets .gsg-preset-btn').forEach((b) => b.classList.remove('active'));
        renderMix();
      }));
      renderMix();
    }

    // 3) Problem Score P1/P2/P3 Simulator
    const pSales = $('sim_pi_sales');
    const pMargin = $('sim_pi_margin');
    const pInv = $('sim_pi_inv');
    const pDist = $('sim_pi_dist');
    const pSup = $('sim_pi_sup');
    const pProt = $('sim_prob_protect');
    if (pSales && pMargin && pInv && pDist && pSup) {
      const PROB_PRESETS = {
        healthy: { s: 4, m: 2, i: 2, d: 2, u: 0 },
        p3: { s: 8, m: 6, i: 7, d: 5, u: 0 },
        p2: { s: 13, m: 8, i: 14, d: 8, u: 2 },
        p1: { s: 22, m: 14, i: 21, d: 9, u: 8 },
      };
      const renderProb = () => {
        const s = Number(pSales.value) || 0;
        const m = Number(pMargin.value) || 0;
        const i = Number(pInv.value) || 0;
        const d = Number(pDist.value) || 0;
        const u = Number(pSup.value) || 0;
        const rawTotal = s + m + i + d + u;
        const prot = Boolean(pProt && pProt.checked);
        const effTotal = prot && rawTotal >= 55 ? 34 : rawTotal;

        $('sim_pl_sales').textContent = String(s);
        $('sim_pl_margin').textContent = String(m);
        $('sim_pl_inv').textContent = String(i);
        $('sim_pl_dist').textContent = String(d);
        $('sim_pl_sup').textContent = String(u);

        $('sim_pb_sales').setAttribute('width', (145 * (s / 25)).toFixed(1));
        $('sim_pt_sales').textContent = `${s} / 25`;
        $('sim_pb_margin').setAttribute('width', (145 * (m / 25)).toFixed(1));
        $('sim_pt_margin').textContent = `${m} / 25`;
        $('sim_pb_inv').setAttribute('width', (145 * (i / 25)).toFixed(1));
        $('sim_pt_inv').textContent = `${i} / 25`;
        $('sim_pb_dist').setAttribute('width', (145 * (d / 15)).toFixed(1));
        $('sim_pt_dist').textContent = `${d} / 15`;
        $('sim_pb_sup').setAttribute('width', (145 * (u / 10)).toFixed(1));
        $('sim_pt_sup').textContent = `${u} / 10`;

        const mx = 40 + Math.min(100, effTotal) * 5.8;
        $('sim_prob_marker').setAttribute('transform', `translate(${mx.toFixed(1)}, 0)`);

        const protBox = $('sim_prob_prot_box');
        const protTxt = $('sim_prob_prot_txt');
        if (prot && rawTotal >= 55) {
          protBox.setAttribute('fill', '#eff6ff');
          protBox.setAttribute('stroke', '#93c5fd');
          protTxt.setAttribute('fill', '#1e40af');
          protTxt.textContent = `🛡️ 防誤判生效：原 ${rawTotal} 分已保護降級至 P3`;
        } else if (prot) {
          protBox.setAttribute('fill', '#f0fdf4');
          protBox.setAttribute('stroke', '#86efac');
          protTxt.setAttribute('fill', '#166534');
          protTxt.textContent = '🛡️ 保護機制已啟用（此 SKU 尚未觸發 P1 上限）';
        } else {
          protBox.setAttribute('fill', '#f1f5f9');
          protBox.setAttribute('stroke', '#cbd5e1');
          protTxt.setAttribute('fill', '#475569');
          protTxt.textContent = '保護機制：未啟用（按原始總分評級）';
        }

        let bg = '#f0fdf4', bd = '#86efac', col = '#166534', pill = '#16a34a', tier = '🟢 正常', act = '維持現有供應與補貨';
        if (effTotal >= 55) {
          bg = '#fef2f2'; bd = '#fca5a5'; col = '#991b1b'; pill = '#dc2626'; tier = '🔴 P1 嚴重'; act = '即時停單、清貨或救缺貨';
        } else if (effTotal >= 35) {
          bg = '#fffbeb'; bd = '#fcd34d'; col = '#92400e'; pill = '#d97706'; tier = '🟠 P2 優先'; act = '本週跟進調撥或檢討促銷';
        } else if (effTotal >= 18) {
          bg = '#eff6ff'; bd = '#93c5fd'; col = '#1e40af'; pill = '#0f5c9c'; tier = '🔵 P3 監察'; act = '定期監察並縮減低效鋪貨';
        }
        $('sim_prob_res_bg').setAttribute('fill', bg);
        $('sim_prob_res_bg').setAttribute('stroke', bd);
        $('sim_prob_score_big').setAttribute('fill', col);
        $('sim_prob_score_big').textContent = `${effTotal} 分`;
        $('sim_prob_tier_pill').setAttribute('fill', pill);
        $('sim_prob_tier_txt').textContent = tier;
        $('sim_prob_act_txt').setAttribute('fill', col);
        $('sim_prob_act_txt').textContent = act;

        const diag = $('sim_prob_diag');
        diag.classList.toggle('is-warn', effTotal >= 35 && effTotal < 55);
        diag.classList.toggle('is-bad', effTotal >= 55);
        diag.innerHTML = prot && rawTotal >= 55
          ? `<strong>即時評級解讀：</strong>原始問題總分為 <strong>${rawTotal} 分</strong>，但因套用「新品／季節品防誤判保護」，系統防止於淡季或上市初期誤判為 P1 淘汰，改列 <strong>P3 監察</strong>。`
          : `<strong>即時評級解讀：</strong>五大維度合計 <strong>${effTotal} 分</strong>（${tier}）— 建議行動：${act}。`;
      };

      $('sim_prob_presets').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-prob-preset]');
        if (!btn) return;
        const p = PROB_PRESETS[btn.dataset.probPreset];
        if (!p) return;
        pSales.value = String(p.s);
        pMargin.value = String(p.m);
        pInv.value = String(p.i);
        pDist.value = String(p.d);
        pSup.value = String(p.u);
        document.querySelectorAll('#sim_prob_presets .gsg-preset-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderProb();
      });
      [pSales, pMargin, pInv, pDist, pSup].forEach((el) => el.addEventListener('input', () => {
        document.querySelectorAll('#sim_prob_presets .gsg-preset-btn').forEach((b) => b.classList.remove('active'));
        renderProb();
      }));
      if (pProt) pProt.addEventListener('change', renderProb);
      renderProb();
    }

    // 4) 4-Quadrant Bubble Action Sandbox
    const bClean = $('sim_bi_clean');
    const bSs = $('sim_bi_ss');
    if (bClean && bSs) {
      const BUB_PRESETS = {
        before: { c: 0, s: 0 },
        clean: { c: 60, s: 0 },
        both: { c: 70, s: 30 },
      };
      const renderBub = () => {
        const c = Number(bClean.value) || 0;
        const s = Number(bSs.value) || 0;
        const badRemaining = 22 * (1 - c / 100);
        const goodRemaining = 78 * (1 - (s / 100) * 0.55);
        const totalStockRatio = (badRemaining + goodRemaining) / 100;
        const newBad = (badRemaining / (badRemaining + goodRemaining)) * 100;
        const newTd = Math.round(118 * totalStockRatio);
        const cashFreed = Math.round((1 - totalStockRatio) * 100);

        $('sim_bl_clean').textContent = `${c}%`;
        $('sim_bl_ss').textContent = `${s}%`;

        // 先計半徑，再將氣泡中心夾在繪圖區（x 60..540 / y 24..204）之內，避免極端數值時氣泡凸出邊框
        const nr = Math.max(16, Math.round(32 * Math.sqrt(totalStockRatio)));
        const nx = Math.max(60 + nr, Math.min(540 - nr, 60 + (newTd - 40) * 4.8));
        const ny = Math.max(24 + nr, Math.min(204 - nr, 24 + (28 - newBad) * 7.5));

        const inGreen = newTd <= 85 && newBad <= 14;
        const inRed = newTd > 85 && newBad > 14;
        const col = inGreen ? '#16a34a' : (inRed ? '#dc2626' : '#d97706');
        const txtCol = inGreen ? '#166534' : (inRed ? '#991b1b' : '#92400e');

        $('sim_bub_path').setAttribute('x2', nx.toFixed(1));
        $('sim_bub_path').setAttribute('y2', ny.toFixed(1));
        $('sim_bub_live').setAttribute('transform', `translate(${nx.toFixed(1)}, ${ny.toFixed(1)})`);
        $('sim_bub_circle').setAttribute('r', String(nr));
        $('sim_bub_circle').setAttribute('fill', col);
        $('sim_bub_circle').setAttribute('stroke', col);
        $('sim_bub_tag').setAttribute('fill', txtCol);
        $('sim_bub_tag').textContent = c === 0 && s === 0 ? '現況' : '改善後';

        $('sim_bub_k_td').textContent = `${newTd} 日`;
        $('sim_bub_k_td').setAttribute('fill', newTd <= 85 ? '#16a34a' : '#dc2626');
        $('sim_bub_k_bad').textContent = `${newBad.toFixed(1)}%`;
        $('sim_bub_k_bad').setAttribute('fill', newBad <= 14 ? '#16a34a' : '#dc2626');
        $('sim_bub_k_cash').textContent = `${cashFreed}%`;

        const zBg = $('sim_bub_zone_bg');
        const zTxt = $('sim_bub_zone_txt');
        if (inGreen) {
          zBg.setAttribute('fill', '#dcfce7'); zBg.setAttribute('stroke', '#86efac');
          zTxt.setAttribute('fill', '#166534'); zTxt.textContent = '🟢 已移入左下健康模範區！';
        } else if (inRed) {
          zBg.setAttribute('fill', '#fee2e2'); zBg.setAttribute('stroke', '#fca5a5');
          zTxt.setAttribute('fill', '#991b1b'); zTxt.textContent = '🔴 仍於右上紅區：須加大清理';
        } else if (newBad <= 14) {
          zBg.setAttribute('fill', '#fef3c7'); zBg.setAttribute('stroke', '#fcd34d');
          zTxt.setAttribute('fill', '#92400e'); zTxt.textContent = '🟠 已入右下區：再減慢流 Safety 即可達標';
        } else {
          zBg.setAttribute('fill', '#fef3c7'); zBg.setAttribute('stroke', '#fcd34d');
          zTxt.setAttribute('fill', '#92400e'); zTxt.textContent = '🟠 已入左上區：再清 Top 10 零銷即進綠區';
        }

        const diag = $('sim_bub_diag');
        diag.classList.toggle('is-warn', !inGreen && !inRed);
        diag.classList.toggle('is-bad', inRed);
        diag.innerHTML = inGreen
          ? `<strong>即時診斷：</strong>清理 <strong>${c}%</strong> 零銷呆貨並下調慢流 Safety <strong>${s}%</strong> 後，氣泡由紅區移入左下綠區（Turnday 降至 <strong>${newTd} 日</strong>、不良佔比降至 <strong>${newBad.toFixed(1)}%</strong>），估計釋放 <strong>${cashFreed}%</strong> 積壓現金！`
          : `<strong>即時診斷：</strong>目前 Turnday 為 <strong>${newTd} 日</strong>、不良佔比 <strong>${newBad.toFixed(1)}%</strong>；${newBad > 14 ? '優先清理 90 日零銷可快速拉低不良佔比，' : '不良佔比已達標，'}再配合收緊慢流 Safety 即可將周轉推入 85 日內的健康綠區。`;
      };

      $('sim_bub_presets').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-bub-preset]');
        if (!btn) return;
        const p = BUB_PRESETS[btn.dataset.bubPreset];
        if (!p) return;
        bClean.value = String(p.c);
        bSs.value = String(p.s);
        document.querySelectorAll('#sim_bub_presets .gsg-preset-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderBub();
      });
      [bClean, bSs].forEach((el) => el.addEventListener('input', () => {
        document.querySelectorAll('#sim_bub_presets .gsg-preset-btn').forEach((b) => b.classList.remove('active'));
        renderBub();
      }));
      renderBub();
    }
  }

  async function init() {
    bindEvents();
    try {
      const me = await apiFetch('/api/portal/exec/me');
      showAppView(me.actor);
      const dateFromUrl = new URLSearchParams(window.location.search).get('date') || '';
      await loadInitialPortalData(dateFromUrl);
    } catch {
      showLoginView();
    }
  }

  void init();
})();
