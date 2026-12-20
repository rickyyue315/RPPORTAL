/* OM（營運經理）Portal：登入、總覽、零銷售代覆、存貨走勢。
   指定 SKU 代覆在 om-designated-sku.js，透過 window.omApp 共用 API。 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const p = window.portal || {};
  const esc = p.escapeHtml || ((v) => String(v ?? ''));
  let csrfToken = null;

  const state = {
    user: null,
    overview: null,
    stores: [],
    loaded: { overview: false, zero: false, dsku: false, stock: false },
    zero: { batches: [], items: [], reasons: [], currentId: null },
  };

  /* ------------------------------------------------------------------ */
  /* API / 登入                                                          */
  /* ------------------------------------------------------------------ */

  async function ensureCsrf() {
    if (csrfToken) return csrfToken;
    try {
      const data = await fetch('/api/csrf', { credentials: 'same-origin' }).then((r) => r.json());
      csrfToken = data?.token || '';
    } catch {
      csrfToken = '';
    }
    return csrfToken;
  }

  async function omApi(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !(options.body instanceof FormData)) headers['Content-Type'] = 'application/json';
    if (options.method && !['GET', 'HEAD', 'OPTIONS'].includes(options.method.toUpperCase())) {
      headers['X-CSRF-Token'] = await ensureCsrf();
    }
    const res = await fetch(url, { ...options, headers, credentials: 'same-origin' });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      if (res.status === 401) {
        showLogin('登入已過期，請重新輸入 OM 名稱及密碼。');
      }
      const err = new Error(data?.error || `請求失敗 (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function showAlert(el, type, message) {
    if (!el) return;
    if (p.showAlert) p.showAlert(el, type, message);
    else el.innerHTML = message ? `<div class="alert ${type}">${message}</div>` : '';
  }

  function showLogin(message) {
    const app = $('om_app');
    const login = $('om_login_section');
    if (app) app.hidden = true;
    if (login) login.hidden = false;
    if ($('om_logout_link')) $('om_logout_link').hidden = true;
    if (message) showAlert($('om_login_error'), 'info', esc(message));
  }

  function showApp(user) {
    state.user = user;
    if ($('om_login_section')) $('om_login_section').hidden = true;
    if ($('om_app')) $('om_app').hidden = false;
    if ($('om_logout_link')) $('om_logout_link').hidden = false;
    if ($('om_who')) $('om_who').textContent = user.display_name || user.username || '';
    setHeader('總覽');
  }

  function setHeader(label) {
    const name = state.user ? (state.user.display_name || state.user.username) : '';
    if ($('om_header')) $('om_header').textContent = `營運經理${name ? ` · ${name}` : ''} · ${label}`;
  }

  async function login(event) {
    event.preventDefault();
    const btn = $('om_login_btn');
    const name = ($('om_login_name')?.value || '').trim();
    // 密碼一律 trim：由 WhatsApp／電郵複製時常夾帶尾隨空白或換行，
    // 伺服器會當成錯誤密碼。產生器不會產生含空白的密碼，所以安全。
    const pass = ($('om_login_pass')?.value || '').trim();
    showAlert($('om_login_error'), '', '');
    if (!name || !pass) {
      showAlert($('om_login_error'), 'error', '請輸入 OM 名稱及密碼');
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = '登入中…'; }
    try {
      await ensureCsrf();
      const data = await omApi('/api/portal/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: name, password: pass }),
      });
      if (!data?.user || data.user.role !== 'om') throw new Error('此帳戶不是 OM 帳戶');
      csrfToken = null;
      $('om_login_pass').value = '';
      showApp(data.user);
      await loadOverview();
      loadZeroReasons().catch(() => {});
      activateTab('tab_om_overview', { silent: true });
    } catch (err) {
      showAlert($('om_login_error'), 'error', esc(err.message));
      const pass = $('om_login_pass');
      if (pass) { pass.focus(); pass.select(); }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '登入'; }
    }
  }

  async function logout(event) {
    if (event) event.preventDefault();
    try {
      await omApi('/api/portal/auth/logout', { method: 'POST', body: JSON.stringify({}) });
    } catch {}
    csrfToken = null;
    state.user = null;
    state.overview = null;
    state.stores = [];
    state.loaded = { overview: false, zero: false, dsku: false, stock: false };
    showLogin('');
    const name = new URLSearchParams(window.location.search).get('user');
    if (name && $('om_login_name')) $('om_login_name').value = name;
  }

  async function checkSession() {
    try {
      const data = await fetch('/api/portal/auth/me', { credentials: 'same-origin' });
      if (!data.ok) throw new Error('未登入');
      const body = await data.json();
      if (body?.user?.role !== 'om') {
        showLogin('目前以其他身份登入。OM 請使用 OM 名稱及 OM 密碼登入（會切換目前的登入身份）。');
        return;
      }
      showApp(body.user);
      await loadOverview();
      loadZeroReasons().catch(() => {});
    } catch {
      showLogin('');
    }
  }

  /* ------------------------------------------------------------------ */
  /* 分頁                                                                */
  /* ------------------------------------------------------------------ */

  const TABS = ['tab_om_overview', 'tab_om_zero', 'tab_om_dsku', 'tab_om_stock'];

  function activateTab(tabId, opts = {}) {
    const tab = $(tabId);
    if (!tab) return;
    TABS.forEach((id) => {
      const item = $(id);
      if (!item) return;
      const active = id === tabId;
      item.classList.toggle('is-active', active);
      item.setAttribute('aria-selected', active ? 'true' : 'false');
      item.tabIndex = active ? 0 : -1;
      const panel = $(item.dataset.panel);
      if (panel) panel.hidden = !active;
    });
    setHeader(tab.dataset.subtitle || '');
    if (!opts.silent) {
      if (tabId === 'tab_om_overview') loadOverview();
      if (tabId === 'tab_om_zero') loadZeroTab();
      if (tabId === 'tab_om_dsku' && window.omDesignatedSku) window.omDesignatedSku.load();
      if (tabId === 'tab_om_stock') loadStock();
    }
    if (!opts.silent) {
      const hash = tabId === 'tab_om_zero' ? '#zero'
        : tabId === 'tab_om_dsku' ? '#designated-sku'
          : tabId === 'tab_om_stock' ? '#stock' : '';
      try {
        history.replaceState(null, '', `${window.location.pathname}${window.location.search}${hash}`);
      } catch {}
    }
  }

  function bindTabs() {
    TABS.forEach((id) => {
      const tab = $(id);
      if (!tab) return;
      tab.addEventListener('click', () => activateTab(id));
      tab.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const index = TABS.indexOf(id);
        const next = event.key === 'ArrowRight'
          ? TABS[(index + 1) % TABS.length]
          : TABS[(index - 1 + TABS.length) % TABS.length];
        $(next)?.focus();
        activateTab(next);
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* 共用格式化                                                          */
  /* ------------------------------------------------------------------ */

  /** 不良 SKU 比率警示線（跟後台存貨頁一致：≥ 20% 標紅） */
  const OVS_CARRY_RATIO_ALERT = 0.2;

  /** 存貨走勢口徑：value = 不良存貨值 ÷ 店舖存貨值；sku = 不良 SKU ÷ Carry SKU */
  let omStockMetric = 'value';
  /** 最近一次 /stock 回應，切換口徑時重用，不用重新打 API */
  let omStockData = null;
  let omHealthMode = 'pct';
  let omDiagTipEl = null;

  function num(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function fmtMoney(value) {
    const n = num(value);
    if (n === null) return '—';
    return `$${Math.round(n).toLocaleString('en-US')}`;
  }

  function fmtRatio(value) {
    const n = num(value);
    if (n === null) return '—';
    return `${(n * 100).toFixed(2)}%`;
  }

  function fmtPt(value) {
    const n = num(value);
    if (n === null) return '—';
    return `${n > 0 ? '+' : ''}${n.toFixed(2)}pt`;
  }

  function deltaClass(value) {
    const n = num(value);
    if (n === null) return '';
    if (n > 0.0001) return 'dash-worse';
    if (n < -0.0001) return 'dash-better';
    return '';
  }

  function deltaArrow(value) {
    const n = num(value);
    if (n === null) return '';
    if (n > 0.0001) return '▲ ';
    if (n < -0.0001) return '▼ ';
    return '＝ ';
  }

  function fmtDate(value) {
    return String(value ?? '').slice(0, 10);
  }

  function deltaHtml(value, opts = {}) {
    if (value === null || value === undefined) return '<span class="om-muted">—</span>';
    const text = `${deltaArrow(value)}${fmtPt(value)}`;
    if (opts.reversed) {
      const n = num(value);
      const cls = n > 0.0001 ? 'dash-better' : n < -0.0001 ? 'dash-worse' : '';
      return `<span class="${cls}">${esc(text)}</span>`;
    }
    return `<span class="${deltaClass(value)}">${esc(text)}</span>`;
  }

  /**
   * KPI 副標用的「較上一期」增減文字（HTML）：綠＝下降（改善）、紅＝上升（轉差）。
   * 顏色只落在這段文字，數值本身不上色。
   */
  function deltaNote(value, label) {
    const n = num(value);
    if (n === null) return `<span class="om-muted">${esc(label)}暫無對比</span>`;
    return `${esc(label)} <span class="${deltaClass(n)}">${deltaArrow(n)}${fmtPt(n)}</span>`;
  }

  function storeLabel(siteCode) {
    const store = state.stores.find((s) => s.site_code === siteCode);
    return store ? `${store.site_code} ${store.shop}` : siteCode;
  }

  function syncStoreSelects() {
    const stores = state.stores;
    const options = stores
      .map((s) => `<option value="${esc(s.site_code)}">${esc(s.site_code)}${s.shop ? ` — ${esc(s.shop)}` : ''}</option>`)
      .join('');
    const all = `<option value="">全部管轄店舖</option>`;
    ['om_zs_site', 'om_ds_site'].forEach((id) => {
      const sel = $(id);
      if (!sel) return;
      const current = sel.value;
      sel.innerHTML = all + options;
      if (current && stores.some((s) => s.site_code === current)) sel.value = current;
    });
    const stockSel = $('om_stock_site');
    if (stockSel) {
      const current = stockSel.value;
      stockSel.innerHTML = `<option value="">OM 管轄合計</option>` + options;
      if (current && stores.some((s) => s.site_code === current)) stockSel.value = current;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 總覽                                                                */
  /* ------------------------------------------------------------------ */

  async function refreshOverview() {
    try {
      const data = await omApi('/api/portal/om/overview');
      state.overview = data;
      state.stores = data.stores || [];
      state.loaded.overview = true;
      syncStoreSelects();
      renderOverview(data);
      showAlert($('om_overview_error'), '', '');
      if ($('om_scope')) {
        $('om_scope').textContent = `管轄 ${state.stores.length} 間店舖：${state.stores.map((s) => s.site_code).join('、') || '—'}`;
      }
    } catch (err) {
      showAlert($('om_overview_error'), 'error', esc(err.message));
      if ($('om_store_body')) {
        $('om_store_body').innerHTML = `<tr><td colspan="7" class="text-center text-secondary">載入失敗：${esc(err.message)}</td></tr>`;
      }
    }
  }

  async function loadOverview() {
    await refreshOverview();
  }

  function stockBySite() {
    const map = new Map();
    for (const row of state.overview?.stock?.stores || []) map.set(row.site_code, row);
    return map;
  }

  function zeroBySite() {
    const map = new Map();
    for (const row of state.overview?.zero_sales?.stores || []) map.set(row.site_code, row);
    return map;
  }

  function dskuBySite() {
    const map = new Map();
    for (const row of state.overview?.designated_sku?.stores || []) map.set(row.site_code, row);
    return map;
  }

  function renderOverview(data) {
    const kpi = $('om_kpi');
    const zs = data.zero_sales || {};
    const ds = data.designated_sku || {};
    const stock = data.stock?.kpi || null;
    if (kpi) {
      kpi.innerHTML = [
        kpiCard(String(state.stores.length), '管轄店舖', '只包括 stores.om 等於你的店舖'),
        kpiCard(String(zs.pending_total ?? 0), '零銷售待回覆 SKU',
          `${zs.stores_pending ?? 0} 間店舖有未回覆項目`, (zs.pending_total ?? 0) > 0 ? 'dash-worse' : 'dash-better'),
        kpiCard(String(ds.pending_matters ?? 0), '指定 SKU 待回事項',
          `${ds.pending_items ?? 0} 個 SKU 明細未回覆`, (ds.pending_matters ?? 0) > 0 ? 'dash-worse' : 'dash-better'),
        kpiCard(stock ? fmtRatio(stock.ratio) : '—', '最新不良存貨佔比',
          stock
            ? `${fmtDate(stock.report_date)}｜全公司 ${fmtRatio(stock.company_ratio)}`
            : '尚未有存貨報表',
          '', stock ? deltaNote(stock.wow_delta_pt, '較上一期') : ''),
      ].join('');
    }

    const zero = zeroBySite();
    const dsMap = dskuBySite();
    const stockMap = stockBySite();
    const body = $('om_store_body');
    if (!body) return;
    if (!state.stores.length) {
      body.innerHTML = '<tr><td colspan="7" class="text-center text-secondary">你目前沒有管轄店舖。</td></tr>';
      return;
    }
    body.innerHTML = state.stores.map((store) => {
      const z = zero.get(store.site_code);
      const d = dsMap.get(store.site_code);
      const s = stockMap.get(store.site_code);
      const total = z ? Number(z.total) : 0;
      const pending = z ? Number(z.pending) : 0;
      const rate = total > 0 ? ((total - pending) / total) * 100 : null;
      const zLabel = z
        ? (z.reply_required === false ? '（本週無須回覆）' : (z.closed_at ? '（已封存）' : (z.is_open ? '' : '（已封存）')))
        : '';
      const zText = z
        ? `${pending} / ${total} 未回覆<div class="hint">${esc(z.week_label)}${zLabel}</div>`
        : '<span class="om-muted">—</span>';
      const dText = d && Number(d.total_matters) > 0
        ? `${Number(d.pending_matters)} / ${Number(d.total_matters)} 事項<div class="hint">${Number(d.pending_items)} 個 SKU 未回覆</div>`
        : '<span class="om-muted">—</span>';
      return `<tr>
        <td><span class="om-site">${esc(store.site_code)}</span><div class="om-shop">${esc(store.shop || '')}</div></td>
        <td>${zText}</td>
        <td>${rate === null ? '<span class="om-muted">—</span>' : `${rate.toFixed(0)}%`}</td>
        <td>${dText}</td>
        <td>${s ? `${fmtRatio(s.ratio)}<div class="hint">SKU ${fmtRatio(s.ovs_carry_ratio)}（${esc(String(s.sku_count_0sale ?? '—'))} / ${esc(String(s.total_sku_carry ?? '—'))}）</div>` : '<span class="om-muted">—</span>'}</td>
        <td>${s ? deltaHtml(s.wow_delta_pt) : '<span class="om-muted">—</span>'}</td>
        <td><div class="om-store-actions">
          <button type="button" data-action="zero" data-site="${esc(store.site_code)}">零銷售</button>
          <button type="button" data-action="dsku" data-site="${esc(store.site_code)}">指定 SKU</button>
          <button type="button" data-action="stock" data-site="${esc(store.site_code)}">走勢</button>
        </div></td>
      </tr>`;
    }).join('');

    body.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const site = btn.dataset.site;
        if (btn.dataset.action === 'zero') {
          if ($('om_zs_site')) $('om_zs_site').value = site;
          activateTab('tab_om_zero');
        } else if (btn.dataset.action === 'dsku') {
          if ($('om_ds_site')) $('om_ds_site').value = site;
          activateTab('tab_om_dsku');
        } else {
          if ($('om_stock_site')) $('om_stock_site').value = site;
          activateTab('tab_om_stock');
        }
      });
    });
  }

  /**
   * KPI 卡。
   * tone：直接為「數值本身」上色，只限狀態類指標（例如待回覆數 > 0 標紅）。
   * subNote：較上一期／較全公司的增減文字（HTML），顏色只套在這段文字上，
   *          數值本身保持深色，避免把「較上期升跌」誤讀成「這個水平高過公司」。
   */
  function kpiCard(value, label, sub, tone, subNote) {
    const subHtml = [sub ? esc(sub) : '', subNote || ''].filter(Boolean).join('｜');
    return `<div class="dash-kpi">
      <div class="dash-kpi-value ${tone || ''}">${esc(value)}</div>
      <div class="dash-kpi-label">${esc(label)}</div>
      ${subHtml ? `<div class="dash-kpi-sub">${subHtml}</div>` : ''}
    </div>`;
  }

  /* ------------------------------------------------------------------ */
  /* 零銷售                                                              */
  /* ------------------------------------------------------------------ */

  async function loadZeroReasons() {
    if (state.zero.reasons.length) return;
    const data = await omApi('/api/portal/om/zero-sales/reasons');
    state.zero.reasons = data.reasons || [];
    const sel = $('om_zs_reason');
    if (sel) {
      sel.innerHTML = state.zero.reasons
        .map((r) => `<option value="${esc(r.code)}">${esc(r.label)}</option>`)
        .join('');
    }
  }

  async function loadZeroBatches() {
    const data = await omApi('/api/portal/om/zero-sales/batches');
    state.zero.batches = data.batches || [];
    const sel = $('om_zs_batch');
    if (!sel) return;
    const prev = sel.value;
    if (!state.zero.batches.length) {
      sel.innerHTML = '<option value="">暫無派發</option>';
      return;
    }
    const fallback = (state.zero.batches.find((b) => b.is_open)
      || state.zero.batches.find((b) => !b.is_archived)
      || state.zero.batches[0]).id;
    sel.innerHTML = '<option value="all">全部週次</option>' + state.zero.batches.map((b) => {
      const latest = b.id === state.zero.batches[0].id ? ' — 最新' : '';
      const label = b.is_archived
        ? `${b.week_label}（已封存 · ${b.total} 個 SKU）`
        : b.reply_required === false
          ? `${b.week_label}（無須回覆 · ${b.total} 個 SKU）${latest}`
          : `${b.week_label}（${b.pending} 未回覆 / ${b.total}）${latest}`;
      return `<option value="${esc(b.id)}">${esc(label)}</option>`;
    }).join('');
    if (prev === 'all') sel.value = 'all';
    else if (prev && state.zero.batches.some((b) => b.id === prev)) sel.value = prev;
    else sel.value = fallback;
  }

  function zeroFilterParams() {
    const params = new URLSearchParams();
    const batch = $('om_zs_batch')?.value || '';
    if (batch && batch !== 'all') params.set('batch_id', batch);
    const site = $('om_zs_site')?.value || '';
    if (site) params.set('site_code', site);
    const status = $('om_zs_status')?.value || '';
    if (status) params.set('status', status);
    const q = ($('om_zs_search')?.value || '').trim();
    if (q) params.set('q', q);
    return params;
  }

  async function loadZeroItems() {
    const params = zeroFilterParams();
    try {
      const data = await omApi(`/api/portal/om/zero-sales/items${params.toString() ? `?${params}` : ''}`);
      state.zero.items = data.items || [];
      renderZeroItems();
      showAlert($('om_zs_error'), '', '');
    } catch (err) {
      showAlert($('om_zs_error'), 'error', esc(err.message));
      if ($('om_zs_list')) $('om_zs_list').innerHTML = `<div class="empty" style="padding:28px">載入失敗：${esc(err.message)}</div>`;
    }
  }

  async function loadZeroTab() {
    try {
      await loadZeroReasons();
      await loadZeroBatches();
      await loadZeroItems();
    } catch (err) {
      showAlert($('om_zs_error'), 'error', esc(err.message));
    }
  }

  function zeroBatchInfo() {
    const id = $('om_zs_batch')?.value || '';
    if (!id || id === 'all') return null;
    return state.zero.batches.find((b) => b.id === id) || null;
  }

  function renderZeroItems() {
    const list = $('om_zs_list');
    if (!list) return;
    const batch = zeroBatchInfo();
    const items = state.zero.items;
    const replied = items.filter((i) => i.status === 'replied').length;
    const rate = items.length ? Math.round((replied / items.length) * 100) : 0;
    const week = batch ? batch.week_label : '全部週次';
    const site = $('om_zs_site')?.value || '';
    if ($('om_zs_info')) {
      $('om_zs_info').innerHTML = `<div class="site-banner">${esc(week)}${site ? ` · ${esc(storeLabel(site))}` : ' · 全部管轄店舖'}</div>
        <div>${items.length} 個 SKU｜${replied} 已回覆（${rate}%）${batch && batch.is_archived ? '｜此週次已封存，只供查閱' : ''}</div>`;
    }
    if (!items.length) {
      list.innerHTML = '<div class="empty" style="padding:36px 16px">沒有符合條件的零銷售資料。試下轉狀態、店舖或清除搜尋字。</div>';
      if ($('om_zs_count')) $('om_zs_count').textContent = '';
      return;
    }
    let html = '<table class="zs-table"><thead><tr><th>店舖</th><th>週次</th><th>SKU</th><th>Brand</th><th>描述</th><th>狀態</th><th>店舖回覆</th><th>SKU 上載日期</th><th></th></tr></thead><tbody>';
    for (const item of items) {
      const payload = item.payload || {};
      const brand = String(payload.Brand || '').split(' - ')[0] || payload.Brand || '';
      const noReply = item.reply_required === false;
      const archived = !noReply && (item.is_archived === true || item.is_open === false);
      const repliedItem = item.status === 'replied';
      const badge = noReply
        ? `<span class="badge-archived">${repliedItem ? '已回覆 · 無須回覆' : '本週無須回覆'}</span>`
        : archived
          ? `<span class="badge-archived">${repliedItem ? '已回覆 · 已封存' : '未回覆 · 已封存'}</span>`
          : repliedItem
            ? '<span class="badge-replied">已回覆</span>'
            : '<span class="badge-pending">未回覆</span>';
      const reply = repliedItem
        ? `${esc(item.reason_label || '')}${item.reason_note ? `<div class="hint">${esc(item.reason_note)}</div>` : ''}`
        : '—';
      const action = noReply
        ? '<span class="zs-closed">無須回覆</span>'
        : archived
          ? '<span class="zs-closed">已封存</span>'
          : `<button class="btn ghost${repliedItem ? '' : ' zs-reply-needed'}" data-om-zs-reply="${esc(item.id)}" type="button">${repliedItem ? '修改代覆' : 'OM 代覆'}</button>`;
      html += `<tr><td><span class="om-site">${esc(item.site_code)}</span></td>
        <td>${esc(item.week_label || '')}</td>
        <td>${esc(item.sku)}</td>
        <td>${esc(brand)}</td>
        <td>${esc(payload['SKU Desc'] || '')}</td>
        <td>${badge}</td>
        <td class="zs-c-reply">${reply}</td>
        <td>${esc(item.batch_date || fmtDate(item.batch_created_at))}</td>
        <td>${action}</td></tr>`;
    }
    html += '</tbody></table>';
    list.innerHTML = html;
    list.querySelectorAll('[data-om-zs-reply]').forEach((btn) => {
      btn.addEventListener('click', () => openZeroReply(btn.dataset.omZsReply));
    });
    if ($('om_zs_count')) $('om_zs_count').textContent = `顯示 ${items.length} 筆`;
  }

  async function openZeroReply(itemId) {
    const item = state.zero.items.find((i) => i.id === itemId);
    if (!item) return;
    if (item.is_open === false) {
      showAlert($('om_zs_error'), 'error', '此週次已封存，OM 不可代覆；如需更正請聯絡 RP Team。');
      return;
    }
    state.zero.currentId = itemId;
    const payload = item.payload || {};
    if ($('om_zs_dialog_title')) {
      $('om_zs_dialog_title').textContent = `${item.status === 'replied' ? '修改代覆' : 'OM 代覆'} — ${item.sku}`;
    }
    if ($('om_zs_dialog_info')) {
      $('om_zs_dialog_info').textContent = `${item.site_code} ${storeLabel(item.site_code)}｜${item.week_label || ''}｜${payload.Brand || ''}｜${payload['SKU Desc'] || ''}`;
    }
    const reasonSel = $('om_zs_reason');
    if (reasonSel) reasonSel.value = item.reason_code || (state.zero.reasons[0]?.code || '');
    if ($('om_zs_note')) $('om_zs_note').value = item.reason_note || '';
    showAlert($('om_zs_reply_error'), '', '');
    $('om_zs_dialog')?.showModal();
  }

  async function saveZeroReply() {
    const itemId = state.zero.currentId;
    if (!itemId) return;
    const btn = $('om_zs_save');
    if (btn) { btn.disabled = true; btn.textContent = '儲存中…'; }
    try {
      await omApi(`/api/portal/om/zero-sales/items/${encodeURIComponent(itemId)}/reply`, {
        method: 'PUT',
        body: JSON.stringify({
          reason_code: $('om_zs_reason')?.value || '',
          reason_note: $('om_zs_note')?.value || '',
        }),
      });
      $('om_zs_dialog')?.close();
      state.zero.currentId = null;
      await loadZeroBatches();
      await loadZeroItems();
      refreshOverview();
    } catch (err) {
      if (err.status === 409) {
        $('om_zs_dialog')?.close();
        await loadZeroBatches();
        await loadZeroItems();
        showAlert($('om_zs_error'), 'error', esc(err.message));
        return;
      }
      showAlert($('om_zs_reply_error'), 'error', esc(err.message));
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '儲存代覆'; }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 存貨走勢                                                            */
  /* ------------------------------------------------------------------ */

  function renderStockKpi(data) {
    const kpi = $('om_stock_kpi');
    if (!kpi) return;
    const k = data.selected_store?.kpi || data.kpi;
    const scope = data.selected_store
      ? `${data.selected_store.site_code} ${data.selected_store.shop || ''}`.trim()
      : '管轄店舖合計';
    if (!k) {
      kpi.innerHTML = '<div class="dash-kpi"><div class="dash-kpi-value">—</div><div class="dash-kpi-label">暫無存貨數據</div><div class="dash-kpi-sub">待 RP Team 上載 I14 報表</div></div>';
      return;
    }
    const skuCounts = k.total_sku_carry === null
      ? 'Carry SKU 未提供'
      : `不良 ${k.sku_count_0sale ?? '—'} / Carry ${k.total_sku_carry}`;
    const companySku = k.company_ovs_carry_ratio === null
      ? '全公司暫無對比'
      : `全公司 ${fmtRatio(k.company_ovs_carry_ratio)}`;
    const companyDItem = k.company_d_item_ratio === null || k.company_d_item_ratio === undefined
      ? '全公司暫無對比'
      : `全公司 ${fmtRatio(k.company_d_item_ratio)}`;
    const dItemSub = k.d_item_ratio === null || k.d_item_ratio === undefined
      ? '最新一期尚未上載 D item 報表'
      : `${k.total_d_item_value != null ? `D item ${fmtMoney(k.total_d_item_value)}｜` : ''}${companyDItem}`;
    const fmtIntVal = (v) => {
      const n = num(v);
      return n === null ? '—' : Math.round(n).toLocaleString('en-US');
    };
    const dItemTurndaySub = k.d_item_turnday == null
      ? (k.total_d_item_qty != null ? `D item 件數 ${fmtIntVal(k.total_d_item_qty)}` : '未上載 D item 報表')
      : [
          k.total_d_item_qty != null ? `件數 ${fmtIntVal(k.total_d_item_qty)}` : '',
          k.company_d_item_turnday != null ? `全公司 ${fmtIntVal(k.company_d_item_turnday)} 日` : '',
        ].filter(Boolean).join('｜');
    kpi.innerHTML = [
      kpiCard(fmtRatio(k.ratio), '不良存貨佔比',
        `${fmtDate(k.report_date)}｜${scope}`, '', deltaNote(k.wow_delta_pt, '較上一期')),
      kpiCard(fmtMoney(k.total_excess), '不良存貨值（P90D 0 Sales）', scope),
      kpiCard(fmtMoney(k.total_soh), '店舖存貨值（CM）', scope),
      kpiCard(fmtRatio(k.ovs_carry_ratio), '不良存貨 SKU ÷ Carry SKU',
        `${skuCounts}｜${companySku}`, '', deltaNote(k.ovs_wow_delta_pt, '較上一期')),
      kpiCard(fmtRatio(k.d_item_ratio), 'D item 佔比',
        dItemSub, '', k.d_item_ratio != null ? deltaNote(k.d_item_wow_delta_pt, '較上一期') : ''),
      kpiCard(k.d_item_turnday == null ? '—' : `${fmtIntVal(k.d_item_turnday)} 日`, 'D item Shop Turnday (90D COGS)',
        dItemTurndaySub),
    ].join('');
  }

  /** 兩個存貨走勢圖共用：valueKey 可選 ratio 或 ovs_carry_ratio。 */
  function renderRatioTrend(opts) {
    const el = $(opts.elId);
    const note = $(opts.noteId);
    const period = $(opts.periodId);
    if (!el) return;
    const series = opts.series || [];
    const omSeries = opts.omSeries || [];
    const company = opts.company || [];
    const isStore = omSeries.length > 0;
    const usable = series.filter((row) => row[opts.valueKey] !== null);
    const companyUsable = company.filter((row) => row[opts.valueKey] !== null);
    const labelRows = [...series, ...omSeries, ...company].filter((row) => row[opts.valueKey] !== null);
    const showLabel = globalThis.ChartLite?.weeklyLabelVisibility?.(labelRows) || (() => true);
    if (period) period.textContent = '';
    if (note) note.textContent = '';
    if (!usable.length) {
      if (globalThis.ChartLite) globalThis.ChartLite.clear(el);
      el.innerHTML = `<div class="ct-empty">${opts.emptyText || '暫無可顯示的走勢。'}</div>`;
      if (note) note.textContent = opts.emptyNote || '待 RP Team 上載最新一期 I14「By Shop」報表後會自動更新。';
      return;
    }
    if (usable.length === 1) {
      if (globalThis.ChartLite) globalThis.ChartLite.clear(el);
      el.innerHTML = '<div class="ct-empty">目前只有 1 期資料，下期上載後會顯示走勢。</div>';
      if (period) period.textContent = fmtDate(usable[0].report_date);
      if (note) note.textContent = opts.singleText ? opts.singleText(usable[0]) : `本期數值 ${fmtRatio(usable[0][opts.valueKey])}。`;
      return;
    }
    const chartApi = globalThis.ChartLite;
    if (!chartApi) {
      el.innerHTML = '<div class="ct-empty">圖表元件未載入，請重新整理頁面。</div>';
      return;
    }
    if (period) {
      period.textContent = `${fmtDate(usable[0].report_date)} 至 ${fmtDate(usable[usable.length - 1].report_date)}，共 ${usable.length} 期`;
    }
    // 三線模式：藍線 = OM 合計、灰虛線 = 全公司、綠線 = 所選店舖（畫最後，壓在最上）
    const omLabel = isStore ? 'OM 管轄合計' : (opts.selfLabel || 'OM 管轄合計');
    const chartSeries = [{
      key: isStore ? 'om' : 'self',
      label: omLabel,
      color: '#0f5c9c',
      points: (isStore ? omSeries : series).map((row) => ({
        date: row.report_date,
        value: row[opts.valueKey],
        showLabel: showLabel(row),
      })),
    }];
    if (companyUsable.length) {
      chartSeries.push({
        key: 'company',
        label: '全公司合計（加權）',
        color: '#94a3b8',
        dashed: true,
        points: companyUsable.map((row) => ({
          date: row.report_date,
          value: row[opts.valueKey],
          showLabel: showLabel(row),
        })),
      });
    }
    if (isStore) {
      chartSeries.push({
        key: 'store',
        label: opts.selfLabel || '所選店舖',
        color: '#0f766e',
        points: series.map((row) => ({
          date: row.report_date,
          value: row[opts.valueKey],
          showLabel: showLabel(row),
        })),
      });
    }
    chartApi.renderLine(el, {
      series: chartSeries,
      height: 260,
      emptyText: opts.emptyText || '暫無數據',
      yFormat: (v) => `${(Number(v) * 100).toFixed(1)}%`,
      tipFormat: (v) => fmtRatio(v),
      // 三線模式只標 OM 合計／全公司兩條參考線；所選店舖（綠線）用 tooltip 看數值
      valueLabels: true,
      labelSeries: isStore ? [0, 1] : undefined,
      labelFormat: (v) => `${(Number(v) * 100).toFixed(1)}%`,
      ariaLabel: `${opts.selfLabel || 'OM 管轄合計'}${isStore ? '、OM 管轄合計、全公司合計' : ''}${opts.ariaLabel || '走勢'}，共 ${usable.length} 期`,
    });
    if (note) {
      const noteText = opts.noteText ? opts.noteText(usable) : '點或懸停圖表可查看該期數值。';
      const storeNote = isStore ? ' 綠線為所選店舖，藍線為 OM 管轄合計，虛線為全公司加權。' : '';
      const hiddenWeekly = [...series, ...omSeries, ...company].some(
        (row) => row[opts.valueKey] !== null && row.report_kind === 'weekly' && !showLabel(row),
      );
      note.textContent = `${noteText}${storeNote}${hiddenWeekly ? ' 同一月份已有月結時，月結前的週更點不標數值（hover 仍可查看）。' : ''}`;
    }
  }

  function currentSelfLabel(data) {
    return data.selected_store
      ? `${data.selected_store.site_code} ${data.selected_store.shop || ''}`.trim()
      : 'OM 管轄合計';
  }

  /**
   * 存貨走勢（單一圖卡）：value = 不良存貨值 ÷ 店舖存貨值；sku = 不良 SKU ÷ Carry SKU。
   * 兩個口徑共用同一個容器，只切換 valueKey／說明，不重新打 API。
   */
  function renderStockChart(data) {
    const selected = data.selected_store;
    const selfLabel = currentSelfLabel(data);
    const storeLegend = $('om_stock_legend_store');
    const storeLegendLabel = $('om_stock_legend_store_label');
    if (storeLegend) storeLegend.hidden = !selected;
    if (selected && storeLegendLabel) storeLegendLabel.textContent = selfLabel;
    if ($('om_stock_legend_self')) $('om_stock_legend_self').textContent = 'OM 管轄合計';

    const isSku = omStockMetric === 'sku';
    const isDItem = omStockMetric === 'd_item';
    const series = selected ? selected.series : data.series;
    const omSeries = selected ? data.series : [];

    if (isDItem) {
      const hasDItemVal = (row) => row.d_item_ratio !== null && row.d_item_ratio !== undefined;
      const dSeries = (series || []).filter(hasDItemVal);
      const dOmSeries = (omSeries || []).filter(hasDItemVal);
      const company = (data.company_series || []).filter(hasDItemVal);
      const companyByDate = new Map((data.company_series || []).map((row) => [row.report_date, row.d_item_ratio]));
      renderRatioTrend({
        elId: 'om_stock_chart',
        periodId: 'om_stock_period',
        noteId: 'om_stock_note',
        valueKey: 'd_item_ratio',
        series: dSeries,
        omSeries: dOmSeries,
        company,
        selfLabel,
        emptyText: '暫無可顯示的 D item 佔比走勢。',
        emptyNote: '待 RP Team 上載 D item Value 報表後會自動更新。',
        ariaLabel: 'D item 佔比趨勢',
        singleText: (row) => `本期 D item 佔比 ${fmtRatio(row.d_item_ratio)}。`,
        noteText: (usable) => {
          const last = usable[usable.length - 1];
          const cmp = companyByDate.get(last.report_date);
          return `最新一期 D item 佔比：${fmtRatio(last.d_item_ratio)}` +
            (cmp === null || cmp === undefined ? '；全公司暫無對比。' : `；全公司 ${fmtRatio(cmp)}。`) +
            ' 公式 = D item 存貨值 ÷ 全店存貨值 (CM)。';
        },
      });
      return;
    }

    if (!isSku) {
      renderRatioTrend({
        elId: 'om_stock_chart',
        periodId: 'om_stock_period',
        noteId: 'om_stock_note',
        valueKey: 'ratio',
        series,
        omSeries,
        company: data.company_series || [],
        selfLabel,
        emptyText: '暫無可顯示的存貨走勢。',
        ariaLabel: '不良存貨佔比趨勢',
        noteText: () => '點或懸停圖表可查看該期數值；OM 合計以管轄店舖加權計算。',
      });
      return;
    }

    const company = (data.company_series || []).filter((row) => row.ovs_carry_ratio !== null);
    const companyByDate = new Map((data.company_series || []).map((row) => [row.report_date, row.ovs_carry_ratio]));
    renderRatioTrend({
      elId: 'om_stock_chart',
      periodId: 'om_stock_period',
      noteId: 'om_stock_note',
      valueKey: 'ovs_carry_ratio',
      series,
      omSeries,
      company,
      selfLabel,
      emptyText: '暫無可顯示的 SKU 比率走勢。',
      ariaLabel: '不良存貨 SKU ÷ Carry SKU 趨勢',
      singleText: (row) => `本期 SKU 比率 ${fmtRatio(row.ovs_carry_ratio)}（不良 ${row.sku_count_0sale ?? '—'} / Carry ${row.total_sku_carry ?? '—'}）。`,
      noteText: (usable) => {
        const last = usable[usable.length - 1];
        const cmp = companyByDate.get(last.report_date);
        return `最新一期：不良 SKU ${last.sku_count_0sale ?? '—'} / Carry SKU ${last.total_sku_carry ?? '—'} = ${fmtRatio(last.ovs_carry_ratio)}` +
          (cmp === null || cmp === undefined ? '；全公司暫無對比。' : `；全公司 ${fmtRatio(cmp)}。`) +
          ' Carry SKU = No. of RF SKU + ND with Stock。';
      },
    });
  }

  /* ---- 管轄店舖不良佔比排名（只列自己 OM 的店） ---- */

  const OM_SHARE_GROUPS = [
    { key: 'local', label: '民生區' },
    { key: 'mix', label: '混合區' },
    { key: 'tourist', label: '遊客區' },
  ];

  /** 報表 Shop Nature 歸一化（與後端 normalizeShopNature 同一套；未知值保留） */
  function omNatureKey(value) {
    const raw = String(value ?? '').trim();
    const normalized = raw.toLowerCase().replace(/[\s_-]+/g, ' ');
    if (['local', 'non tourist', 'nontourist', 'resident', '民生區', '本地客'].includes(normalized)) return 'local';
    if (['mix', 'mixed', '混合區', '混合'].includes(normalized)) return 'mix';
    if (['tourist', '遊客區'].includes(normalized)) return 'tourist';
    if (!raw) return 'unassigned';
    return `nature:${raw}`;
  }

  /**
   * 每店一條柱，跟 admin「店舖佔比」同一套視覺：柱頂百分比、柱底店號＋店名。
   * 全部店舖都列出（含缺值），缺值畫 2px 灰柱排最後，永不當 0%。
   */
  function renderOmShare(data) {
    const wrap = $('om_share_chart');
    const note = $('om_share_note');
    if (!wrap) return;
    const isSku = omStockMetric === 'sku';
    const isDItem = omStockMetric === 'd_item';
    const pick = isSku ? (row) => num(row.ovs_carry_ratio) : isDItem ? (row) => num(row.d_item_ratio) : (row) => num(row.ratio);
    const numOf = isSku ? (row) => num(row.sku_count_0sale) : isDItem ? (row) => num(row.total_d_item_value) : (row) => num(row.total_excess);
    const denOf = isSku ? (row) => num(row.total_sku_carry) : (row) => num(row.total_soh);
    const rows = Array.isArray(data.stores) ? data.stores : [];
    if (note) note.textContent = '';

    if (!rows.length) {
      wrap.innerHTML = '<div class="ct-empty">暫無可顯示的店舖排名。</div>';
      return;
    }

    const buckets = new Map();
    for (const row of rows) {
      const key = omNatureKey(row.shop_nature ?? row.nature ?? '');
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(row);
    }
    const groups = OM_SHARE_GROUPS
      .filter((def) => buckets.has(def.key))
      .map((def) => ({ ...def, rows: buckets.get(def.key) }));
    for (const [key, list] of buckets) {
      if (OM_SHARE_GROUPS.some((def) => def.key === key)) continue;
      groups.push({ key, label: key === 'unassigned' ? '未填 Shop Nature' : String(list[0].shop_nature || '').trim(), rows: list });
    }

    const alert = isSku ? OVS_CARRY_RATIO_ALERT : isDItem ? 0.15 : 0.1;
    const baseBarColor = isDItem ? '#d97706' : '#0f766e';
    const storeCount = rows.length;
    const periodText = rows.map((row) => row.report_date).filter(Boolean).sort().pop() || '';
    if (note) {
      note.textContent = `${periodText ? `${fmtDate(periodText)} · ` : ''}${storeCount} 店`;
    }

    wrap.innerHTML = `<div class="om-share">${groups.map((group) => {
      const sorted = group.rows.slice().sort((a, b) => {
        const av = pick(a);
        const bv = pick(b);
        if (av === null && bv === null) return String(a.site_code || '').localeCompare(String(b.site_code || ''));
        if (av === null) return 1;
        if (bv === null) return -1;
        if (bv !== av) return bv - av;
        return String(a.site_code || '').localeCompare(String(b.site_code || ''));
      });
      const usable = sorted.filter((row) => pick(row) !== null);
      const topValue = usable.length ? (pick(usable[0]) || 0) : 0;
      const secondValue = usable.length > 1 ? (pick(usable[1]) || 0) : topValue;
      // 門檻 2 倍：1.3–1.8 倍屬正常差距，硬截斷會令最高的兩根柱看起來一樣高
      const scaleMax = topValue > 0 && secondValue > 0 && topValue > secondValue * 2 ? secondValue : topValue;
      const capped = scaleMax < topValue;

      let numSum = 0;
      let denSum = 0;
      let hasNum = false;
      let hasDen = false;
      for (const row of group.rows) {
        const n = numOf(row);
        const d = denOf(row);
        if (n !== null) { numSum += n; hasNum = true; }
        if (d !== null && d > 0) { denSum += d; hasDen = true; }
      }
      const weighted = hasNum && hasDen && denSum > 0 ? numSum / denSum : null;

      const cols = sorted.map((row) => {
        const ratio = pick(row);
        const n = numOf(row);
        const d = denOf(row);
        const heightStyle = ratio === null || scaleMax <= 0
          ? '2px'
          : `${Math.max(1.5, Math.min(100, (ratio / scaleMax) * 100)).toFixed(1)}%`;
        const overflow = ratio !== null && capped && ratio > scaleMax * 1.02;
        const barColor = ratio === null ? '#c8d3de' : ratio >= alert ? '#c0392b' : baseBarColor;
        const site = String(row.site_code || '');
        const fullName = String(row.shop || '').trim();
        const tipParts = [
          `${site} ${fullName}`.trim(),
          ratio === null ? '比率缺值' : fmtRatio(ratio),
          isSku ? `${n ?? '—'} ÷ ${d ?? '—'}` : `${fmtMoney(n)} ÷ ${fmtMoney(d)}`,
          row.report_date ? fmtDate(row.report_date) : '',
        ].filter(Boolean);
        return `<button type="button" class="om-share-col${ratio === null ? ' is-missing' : ''}${overflow ? ' is-capped' : ''}"
          data-om-share-site="${esc(site)}" title="${esc(tipParts.join('｜'))}" aria-label="${esc(tipParts.join('｜'))}">
          <span class="om-share-plotarea">
            <i class="om-share-bar" style="height:${heightStyle};background-color:${barColor}">${ratio === null ? '' : `<b class="om-share-tip">${fmtRatio(ratio)}</b>`}</i>
          </span>
          <span class="om-share-site">${esc(site)}</span>
          <span class="om-share-shop" title="${esc(fullName)}">${esc(fullName.length > 16 ? `${fullName.slice(0, 16)}…` : fullName)}</span>
        </button>`;
      }).join('');

      // 手機／平板（CSS ≤900px 才顯示）：一行一店，店號＋店名橫向排，毋須旋轉文字，
      // 店名較長亦不會被 22px 闊的直排欄位擠到疊字；8 間店也不用橫向拖動。
      const rowsHtml = sorted.map((row) => {
        const ratio = pick(row);
        const site = String(row.site_code || '');
        const fullName = String(row.shop || '').trim();
        const overflow = ratio !== null && capped && ratio > scaleMax * 1.02;
        const barColor = ratio === null ? '#c8d3de' : ratio >= alert ? '#c0392b' : baseBarColor;
        const widthStyle = ratio === null || scaleMax <= 0
          ? '0'
          : `${Math.max(1.5, Math.min(100, (ratio / scaleMax) * 100)).toFixed(1)}%`;
        const label = `${site} ${fullName}`.trim();
        const valueText = ratio === null ? '缺值' : fmtRatio(ratio);
        return `<button type="button" class="om-share-row${ratio === null ? ' is-missing' : ''}${overflow ? ' is-capped' : ''}"
          data-om-share-site="${esc(site)}" title="${esc(label)}" aria-label="${esc(`${label}｜${valueText}`)}">
          <span class="om-share-row-line">
            <span class="om-share-row-site">${esc(site)}</span>
            <span class="om-share-row-shop">${esc(fullName)}</span>
            <span class="om-share-row-value">${esc(valueText)}</span>
          </span>
          <span class="om-share-row-track"><i class="om-share-row-fill" style="width:${widthStyle};background:${barColor}"></i></span>
        </button>`;
      }).join('');

      const metaBits = [
        { text: `${group.rows.length} 店` },
        weighted === null ? { text: '加權 —' } : { text: `加權 ${fmtRatio(weighted)}`, total: true },
        ...(usable.length ? [{ text: `最高 ${fmtRatio(topValue)}` }] : []),
        ...(capped ? [{ text: '最高值截斷' }] : []),
        ...(group.rows.length - usable.length ? [{ text: `${group.rows.length - usable.length} 間缺值` }] : []),
      ];

      // flex-grow = 該組店數 → 三組並排時每根柱寬一致（跟 Excel 店舖佔比一樣）
      return `<section class="om-share-group" style="flex-grow:${group.rows.length}">
        <div class="om-share-head">
          <span class="om-share-name">${esc(group.label)}</span>
          ${metaBits.map((item) => `<span class="om-share-meta${item.total ? ' om-share-meta--total' : ''}">${esc(item.text)}</span>`).join('')}
        </div>
        <div class="om-share-bars"><div class="om-share-scroll"><div class="om-share-plot">${cols}</div></div></div>
        <div class="om-share-rows">${rowsHtml}</div>
      </section>`;
    }).join('')}</div>`;

    // 按柱 = 把上方走勢圖切到該店（跟表格的店號連結同一行為）
    wrap.querySelectorAll('[data-om-share-site]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const site = btn.dataset.omShareSite || '';
        if (!site) return;
        if ($('om_stock_site')) $('om_stock_site').value = site;
        loadStock();
      });
    });
  }

  function renderStockStores(data) {
    const body = $('om_stock_table_body');
    if (!body) return;
    const rows = (data.stores || []).slice().sort((a, b) => {
      if (a.ratio === null && b.ratio === null) return a.site_code.localeCompare(b.site_code);
      if (a.ratio === null) return 1;
      if (b.ratio === null) return -1;
      return b.ratio - a.ratio;
    });
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="12" class="text-center text-secondary">暫無存貨數據。</td></tr>';
      return;
    }
    const fmtIntCell = (v) => {
      const n = num(v);
      return n === null ? '—' : Math.round(n).toLocaleString('en-US');
    };
    body.innerHTML = rows.map((row) => `<tr>
      <td><button type="button" class="om-link-btn" data-stock-site="${esc(row.site_code)}">${esc(row.site_code)}</button><div class="om-shop">${esc(row.shop || '')}</div></td>
      <td>${row.report_date ? `${esc(fmtDate(row.report_date))}<div class="hint">${esc(row.report_kind || '')}</div>` : '<span class="om-muted">—</span>'}</td>
      <td>${fmtMoney(row.total_excess)}</td>
      <td>${fmtMoney(row.total_soh)}</td>
      <td>${fmtRatio(row.ratio)}</td>
      <td>${deltaHtml(row.wow_delta_pt)}</td>
      <td>${esc(String(row.sku_count_0sale ?? '—'))} / ${esc(String(row.total_sku_carry ?? '—'))}${row.rf_sku_count !== null && row.rf_sku_count !== undefined ? `<div class="hint">RF ${esc(String(row.rf_sku_count))}</div>` : ''}</td>
      <td>${fmtRatio(row.ovs_carry_ratio)}${row.ovs_wow_delta_pt == null ? '' : `<div class="hint">${deltaHtml(row.ovs_wow_delta_pt)}</div>`}</td>
      <td>${fmtIntCell(row.total_d_item_qty)}</td>
      <td>${fmtMoney(row.total_d_item_value)}</td>
      <td>${fmtRatio(row.d_item_ratio)}${row.d_item_wow_delta_pt == null ? '' : `<div class="hint">${deltaHtml(row.d_item_wow_delta_pt)}</div>`}</td>
      <td>${row.d_item_turnday == null ? '—' : `${fmtIntCell(row.d_item_turnday)} 日`}</td>
    </tr>`).join('');
    body.querySelectorAll('[data-stock-site]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if ($('om_stock_site')) $('om_stock_site').value = btn.dataset.stockSite;
        loadStock();
      });
    });
  }

  async function loadStock() {
    const site = $('om_stock_site')?.value || '';
    try {
      const data = await omApi(`/api/portal/om/stock${site ? `?site_code=${encodeURIComponent(site)}` : ''}`);
      omStockData = data;
      renderStockKpi(data);
      renderStockChart(data);
      renderOmDiagBubble(data);
      renderOmDiagHealth(data);
      renderOmShare(data);
      renderStockStores(data);
      showAlert($('om_stock_error'), '', '');
    } catch (err) {
      showAlert($('om_stock_error'), 'error', esc(err.message));
    }
  }

  /** 切換走勢口徑：兩個圖卡已合併，只重畫圖與排名，不重新打 API */
  function setStockMetric(metric) {
    const next = metric === 'sku' ? 'sku' : metric === 'd_item' ? 'd_item' : 'value';
    if (next === omStockMetric) return;
    omStockMetric = next;
    document.querySelectorAll('[data-om-stock-metric]').forEach((btn) => {
      const active = btn.dataset.omStockMetric === omStockMetric;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    if (!omStockData) return;
    renderStockChart(omStockData);
    renderOmShare(omStockData);
  }

  /* ------------------------------------------------------------------ */
  /* 圖表放大／匯出（PDF／SVG／JPG／PNG）                                  */
  /* ------------------------------------------------------------------ */

  function mountChartExports() {
    const cx = globalThis.ChartExport;
    const cz = globalThis.ChartZoom;

    if (cz) {
      cz.mount('om_stock_export', {
        target: () => $('om_stock_chart_card'),
        dialogLabel: '存貨走勢',
      });
      cz.mount('om_share_export', {
        target: () => $('om_share_card'),
        dialogLabel: '管轄店舖不良佔比排名',
      });
      cz.mount('om_bubble_export', {
        target: () => $('om_diag_bubble_card'),
        dialogLabel: '管轄店舖存貨效率四象限氣泡圖',
      });
      cz.mount('om_health_export', {
        target: () => $('om_diag_health_card'),
        dialogLabel: '管轄店舖存貨 3 層健康結構',
      });
    }

    if (!cx) return;

    cx.mount('om_stock_export', {
      target: () => $('om_stock_chart'),
      title: '存貨走勢',
      subtitle: () => {
        const period = $('om_stock_period')?.textContent || '';
        const metric = omStockMetric === 'sku'
          ? '不良存貨 SKU ÷ Carry SKU'
          : omStockMetric === 'd_item'
            ? '每週 D item 佔比'
            : '每週不良存貨佔比';
        return [metric, period].filter(Boolean).join(' · ');
      },
      filename: () => `NDRF_OM存貨走勢_${state.user?.display_name || state.user?.username || 'OM'}`,
      dataTable: true,
    });

    cx.mount('om_share_export', {
      target: () => $('om_share_chart'),
      title: () => (omStockMetric === 'sku'
        ? '管轄店舖不良 SKU 比率排名'
        : omStockMetric === 'd_item'
          ? '管轄店舖 D item 佔比排名'
          : '管轄店舖不良佔比排名'),
      subtitle: () => {
        const scope = $('om_share_note')?.textContent || '';
        const metric = omStockMetric === 'sku'
          ? '不良 SKU ÷ Carry SKU'
          : omStockMetric === 'd_item'
            ? 'D item 佔比'
            : '不良存貨佔比';
        return [scope, metric].filter(Boolean).join(' · ');
      },
      filename: () => `NDRF_OM店舖排名_${state.user?.display_name || state.user?.username || 'OM'}`,
    });

    cx.mount('om_bubble_export', {
      target: () => $('om_bubble_wrap'),
      title: '管轄店舖存貨效率四象限氣泡圖',
      subtitle: () => `${omStockData?.kpi?.report_date || ''}`.trim(),
      filename: () => `NDRF_OM存貨效率四象限_${state.user?.display_name || state.user?.username || 'OM'}`,
    });

    cx.mount('om_health_export', {
      target: () => $('om_health_wrap'),
      title: '管轄店舖存貨 3 層健康結構',
      subtitle: () => `${omHealthMode === 'pct' ? '佔比 %' : '金額 $'} · ${omStockData?.kpi?.report_date || ''}`.trim(),
      filename: () => `NDRF_OM存貨健康結構_${omHealthMode}`,
    });
  }

  /* ------------------------------------------------------------------ */
  /* OM 轄下店舖診斷圖：四象限氣泡圖 + 3 層存貨健康結構                    */
  /* ------------------------------------------------------------------ */

  function ensureOmDiagTip() {
    if (omDiagTipEl && document.body.contains(omDiagTipEl)) return omDiagTipEl;
    const el = document.createElement('div');
    el.className = 'dash-diag-tip';
    el.hidden = true;
    document.body.appendChild(el);
    omDiagTipEl = el;
    return el;
  }

  function showOmDiagTip(evt, html) {
    const tip = ensureOmDiagTip();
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

  function hideOmDiagTip() {
    if (omDiagTipEl) omDiagTipEl.hidden = true;
  }

  function fmtCompactMoney(value) {
    const n = num(value);
    if (n === null) return '—';
    const abs = Math.abs(n);
    if (abs >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
    return `$${Math.round(n).toLocaleString('en-US')}`;
  }

  function omNatureMeta(value) {
    const raw = String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
    if (['local', 'non tourist', 'nontourist', 'resident', '民生區', '本地客'].includes(raw)) return { label: '民生區', color: '#0f5c9c' };
    if (['mix', 'mixed', '混合區', '混合'].includes(raw)) return { label: '混合區', color: '#d97706' };
    if (['tourist', '遊客區'].includes(raw)) return { label: '遊客區', color: '#0f766e' };
    return { label: '其他', color: '#64748b' };
  }

  function omShortShop(row) {
    const code = String((row && row.site_code) || '').trim();
    const name = String((row && row.shop) || '').trim();
    if (!code || !name) return name;
    const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return name.replace(new RegExp(`^${escaped}(?=[\\s\\-–—:：|/]|$)[\\s\\-–—:：|/]*`, 'i'), '').trim() || name;
  }

  function renderOmDiagBubble(data) {
    const wrap = $('om_bubble_wrap');
    const legend = $('om_bubble_legend');
    if (!wrap) return;
    const rows = Array.isArray(data?.stores) ? data.stores : [];
    const selectedSite = $('om_stock_site')?.value || '';

    const items = rows
      .map((r) => {
        const soh = num(r.total_soh);
        const ratio = num(r.ratio);
        const turnday = num(r.shop_turnday);
        const dailyCogs = num(r.p90d_daily_cogs);
        if (soh === null || soh <= 0 || ratio === null || turnday === null || turnday <= 0) return null;
        return {
          site: String(r.site_code || ''),
          shop: omShortShop(r),
          natureMeta: omNatureMeta(r.shop_nature),
          soh,
          excess0: num(r.total_excess) ?? 0,
          excessOver2: num(r.excess_value_over2) ?? 0,
          ratioPct: ratio * 100,
          turnday,
          dailyCogs: dailyCogs !== null && dailyCogs > 0 ? dailyCogs : soh / turnday,
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.soh - a.soh);

    if (!items.length) {
      wrap.innerHTML = '<div class="ct-empty">管轄店舖暫無有效的週轉日數（Turnday）及不良存貨佔比數據。</div>';
      if (legend) legend.innerHTML = '';
      return;
    }

    const totalSoh = items.reduce((s, d) => s + d.soh, 0);
    const totalExcess0 = items.reduce((s, d) => s + d.excess0, 0);
    const totalDailyCogs = items.reduce((s, d) => s + d.dailyCogs, 0);
    const benchRatioPct = totalSoh > 0 ? (totalExcess0 / totalSoh) * 100 : 10;
    const benchTurnday = totalDailyCogs > 0 ? totalSoh / totalDailyCogs : 90;

    const xMax = Math.max(60, Math.ceil((Math.max(...items.map((d) => d.turnday)) * 1.15) / 20) * 20);
    const yMax = Math.max(15, Math.ceil((Math.max(...items.map((d) => d.ratioPct)) * 1.32) / 5) * 5);

    const W = 540;
    const H = 300;
    const padL = 44;
    const padR = 18;
    const padT = 26;
    const padB = 40;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const sx = (v) => padL + (Math.min(xMax, Math.max(0, v)) / xMax) * plotW;
    const sy = (v) => padT + plotH - (Math.min(yMax, Math.max(0, v)) / yMax) * plotH;
    const maxSoh = Math.max(1, ...items.map((d) => d.soh));
    const sr = (v) => 6 + Math.sqrt(v / maxSoh) * 14;

    const bx = sx(benchTurnday);
    const by = sy(benchRatioPct);

    let svg = `<svg class="dash-diag-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="管轄店舖存貨效率四象限">`;
    svg += `<rect x="${bx.toFixed(1)}" y="${padT}" width="${Math.max(0, W - padR - bx).toFixed(1)}" height="${Math.max(0, by - padT).toFixed(1)}" fill="#fef2f2" opacity="0.65" />`;
    svg += `<rect x="${padL}" y="${by.toFixed(1)}" width="${Math.max(0, bx - padL).toFixed(1)}" height="${Math.max(0, H - padB - by).toFixed(1)}" fill="#f0fdf4" opacity="0.65" />`;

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

    svg += `<line x1="${bx.toFixed(1)}" y1="${padT}" x2="${bx.toFixed(1)}" y2="${H - padB}" stroke="#475569" stroke-width="1.3" stroke-dasharray="4,4" opacity="0.75" />`;
    svg += `<line x1="${padL}" y1="${by.toFixed(1)}" x2="${W - padR}" y2="${by.toFixed(1)}" stroke="#475569" stroke-width="1.3" stroke-dasharray="4,4" opacity="0.75" />`;
    svg += `<text x="${bx.toFixed(1)}" y="${padT - 7}" text-anchor="middle" fill="#334155" font-size="10" font-weight="700">OM 基準 ${Math.round(benchTurnday)}日</text>`;
    svg += `<text x="${W - padR - 4}" y="${Math.max(padT + 26, by - 5).toFixed(1)}" text-anchor="end" fill="#334155" font-size="10" font-weight="700">OM 基準 ${benchRatioPct.toFixed(1)}%</text>`;

    svg += `<text x="${W - padR - 6}" y="${padT + 13}" text-anchor="end" fill="#b42318" font-size="9.5" font-weight="600" opacity="0.78">慢週轉＋高死貨（優先清貨）</text>`;
    svg += `<text x="${padL + 6}" y="${padT + 13}" text-anchor="start" fill="#b45309" font-size="9.5" font-weight="600" opacity="0.78">快週轉＋高死貨（清尾貨）</text>`;
    svg += `<text x="${W - padR - 6}" y="${H - padB - 6}" text-anchor="end" fill="#b45309" font-size="9.5" font-weight="600" opacity="0.78">慢週轉＋低死貨（存貨過多）</text>`;
    svg += `<text x="${padL + 6}" y="${H - padB - 6}" text-anchor="start" fill="#15803d" font-size="9.5" font-weight="600" opacity="0.78">健康模範區</text>`;

    items.forEach((d, idx) => {
      const cx = sx(d.turnday);
      const cy = sy(d.ratioPct);
      const r = sr(d.soh);
      const isSelected = selectedSite && selectedSite === d.site;
      svg += `<g class="dash-diag-hit" data-om-bubble-idx="${idx}">`;
      svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${d.natureMeta.color}" fill-opacity="${isSelected ? '0.45' : '0.24'}" stroke="${isSelected ? '#0f172a' : d.natureMeta.color}" stroke-width="${isSelected ? '2.5' : '1.7'}" />`;
      svg += '</g>';
    });

    const placed = [];
    items
      .map((d) => ({ d, cx: sx(d.turnday), cy: sy(d.ratioPct), r: sr(d.soh) }))
      .sort((a, b) => a.cy - b.cy)
      .forEach((p) => {
        const aboveY = Math.max(padT + 14, p.cy - p.r - 4);
        const belowY = Math.min(H - padB - 4, p.cy + p.r + 11);
        const collides = (lx, ly) => placed.some((o) => Math.abs(o.x - lx) < 44 && Math.abs(o.y - ly) < 13);
        let ly = aboveY;
        if (collides(p.cx, aboveY) && !collides(p.cx, belowY)) ly = belowY;
        placed.push({ x: p.cx, y: ly });
        svg += `<text x="${p.cx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" fill="#0f172a" font-size="9.5" font-weight="700" paint-order="stroke" stroke="#ffffff" stroke-width="3" stroke-linejoin="round" style="pointer-events:none">${esc(p.d.site)}</text>`;
      });

    svg += `<text x="${(padL + plotW / 2).toFixed(1)}" y="${H - 5}" text-anchor="middle" fill="#475569" font-size="11">Shop Turnday (90D COGS，週轉日數 · 愈左愈快)</text>`;
    svg += `<text x="12" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" fill="#475569" font-size="11" transform="rotate(-90 12 ${(padT + plotH / 2).toFixed(1)})">不良存貨佔比 (%)</text>`;
    svg += '</svg>';

    wrap.innerHTML = svg;
    if (legend) {
      const highRiskCount = items.filter((d) => d.turnday >= benchTurnday && d.ratioPct >= benchRatioPct).length;
      legend.innerHTML = `<span class="dash-legend-item"><i style="display:inline-block;width:10px;height:10px;border-radius:50%;background:#0f5c9c"></i>民生區</span>`
        + `<span class="dash-legend-item"><i style="display:inline-block;width:10px;height:10px;border-radius:50%;background:#d97706"></i>混合區</span>`
        + `<span class="dash-legend-item"><i style="display:inline-block;width:10px;height:10px;border-radius:50%;background:#0f766e"></i>遊客區</span>`
        + `<span class="dash-legend-item hint">${items.length} 店 · 右上高風險 ${highRiskCount} 店</span>`;
    }

    wrap.querySelectorAll('[data-om-bubble-idx]').forEach((el) => {
      const d = items[Number(el.dataset.omBubbleIdx)];
      el.addEventListener('mousemove', (e) => {
        showOmDiagTip(
          e,
          `<div class="dash-tip-title">${esc(d.site)} ${esc(d.shop)}（${esc(d.natureMeta.label)}）</div>`
            + `<div>週轉日數（Turnday）：<b>${Math.round(d.turnday)} 日</b></div>`
            + `<div>不良存貨佔比：<b>${d.ratioPct.toFixed(2)}%</b>（${fmtCompactMoney(d.excess0)}）</div>`
            + `<div>過量慢銷（&gt;2×月銷）：<b>${fmtCompactMoney(d.excessOver2)}</b></div>`
            + `<div>全店存貨值（SOH）：<b>${fmtCompactMoney(d.soh)}</b></div>`
            + `<div class="hint" style="color:#93c5fd;margin-top:4px">按一下切換上方走勢圖到 ${esc(d.site)} →</div>`,
        );
      });
      el.addEventListener('mouseleave', hideOmDiagTip);
      el.addEventListener('click', () => {
        hideOmDiagTip();
        if ($('om_stock_site')) {
          $('om_stock_site').value = d.site;
          void loadStock();
        }
      });
    });
  }

  function renderOmDiagHealth(data) {
    const wrap = $('om_health_wrap');
    const legend = $('om_health_legend');
    if (!wrap) return;
    const rows = Array.isArray(data?.stores) ? data.stores : [];
    const isPct = omHealthMode === 'pct';

    const entries = rows
      .map((r) => {
        const soh = num(r.total_soh);
        if (soh === null || soh <= 0) return null;
        const zero = Math.max(0, num(r.total_excess) ?? 0);
        const over2 = Math.max(0, num(r.excess_value_over2) ?? 0);
        const healthy = Math.max(0, soh - zero - over2);
        const total = Math.max(soh, zero + over2);
        return {
          site: String(r.site_code || ''),
          label: `${r.site_code || ''} ${omShortShop(r)}`.trim(),
          total,
          healthy,
          over2,
          zero,
        };
      })
      .filter(Boolean)
      .sort((a, b) => (isPct
        ? ((b.over2 + b.zero) / b.total) - ((a.over2 + a.zero) / a.total)
        : (b.over2 + b.zero) - (a.over2 + a.zero)))
      .slice(0, 12);

    if (!entries.length) {
      wrap.innerHTML = '<div class="ct-empty">管轄店舖暫無存貨健康結構數據。</div>';
      if (legend) legend.innerHTML = '';
      return;
    }

    const W = 540;
    const rowH = 28;
    const padL = 122;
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

    let svg = `<svg class="dash-diag-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="管轄店舖存貨 3 層健康結構">`;
    entries.forEach((r, i) => {
      const y = padT + i * rowH + 5;
      const denom = isPct ? r.total : maxTot;
      let x = padL;
      const shortLbl = r.label.length > 15 ? `${r.label.slice(0, 15)}…` : r.label;
      svg += `<g class="dash-diag-hit" data-om-hl-idx="${i}">`;
      svg += `<text x="${padL - 8}" y="${y + 13}" text-anchor="end" fill="#1e293b" font-size="11" font-weight="600">${esc(shortLbl)}</text>`;
      segDefs.forEach((seg) => {
        const val = r[seg.key] || 0;
        if (val <= 0) return;
        const w = (val / denom) * plotW;
        svg += `<rect x="${x.toFixed(1)}" y="${y}" width="${Math.max(1.2, w).toFixed(1)}" height="18" fill="${seg.color}" fill-opacity="0.86" />`;
        x += w;
      });
      const warnPct = r.total > 0 ? ((r.over2 + r.zero) / r.total) * 100 : 0;
      const endLbl = isPct ? `異常 ${warnPct.toFixed(1)}%` : fmtCompactMoney(r.total);
      svg += `<text x="${(x + 7).toFixed(1)}" y="${y + 13}" fill="${isPct && warnPct >= 30 ? '#b42318' : '#475569'}" font-size="10.5" font-weight="600">${esc(endLbl)}</text>`;
      svg += '</g>';
    });
    svg += '</svg>';

    wrap.innerHTML = svg;
    if (legend) {
      legend.innerHTML = segDefs.map((s) => `<span class="dash-legend-item"><i style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${s.color}"></i>${s.label}</span>`).join('');
    }
    wrap.querySelectorAll('[data-om-hl-idx]').forEach((el) => {
      const r = entries[Number(el.dataset.omHlIdx)];
      const pct = (v) => (r.total > 0 ? `${((v / r.total) * 100).toFixed(1)}%` : '0%');
      el.addEventListener('mousemove', (e) => {
        showOmDiagTip(
          e,
          `<div class="dash-tip-title">${esc(r.label)}（總存貨 ${fmtCompactMoney(r.total)}）</div>`
            + `<div>🟢 健康存貨：<b>${fmtCompactMoney(r.healthy)}</b>（${pct(r.healthy)}）</div>`
            + `<div>🟠 過量慢銷：<b>${fmtCompactMoney(r.over2)}</b>（${pct(r.over2)}）</div>`
            + `<div>🔴 90日0銷售：<b>${fmtCompactMoney(r.zero)}</b>（${pct(r.zero)}）</div>`
            + `<div class="hint" style="color:#93c5fd;margin-top:4px">按一下切換上方走勢圖到 ${esc(r.site)} →</div>`,
        );
      });
      el.addEventListener('mouseleave', hideOmDiagTip);
      el.addEventListener('click', () => {
        hideOmDiagTip();
        if ($('om_stock_site')) {
          $('om_stock_site').value = r.site;
          void loadStock();
        }
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* 初始化                                                              */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    $('om_login_form')?.addEventListener('submit', login);
    $('om_login_pass_toggle')?.addEventListener('click', () => {
      const pass = $('om_login_pass');
      const btn = $('om_login_pass_toggle');
      if (!pass) return;
      const showing = pass.type === 'text';
      pass.type = showing ? 'password' : 'text';
      if (btn) btn.textContent = showing ? '顯示' : '隱藏';
      pass.focus();
    });
    $('om_logout_link')?.addEventListener('click', logout);
    $('om_refresh')?.addEventListener('click', async () => {
      await loadOverview();
      if ($('tab_om_zero')?.getAttribute('aria-selected') === 'true') await loadZeroTab();
      if ($('tab_om_dsku')?.getAttribute('aria-selected') === 'true' && window.omDesignatedSku) await window.omDesignatedSku.load();
      if ($('tab_om_stock')?.getAttribute('aria-selected') === 'true') await loadStock();
    });
    $('om_zs_refresh')?.addEventListener('click', () => loadZeroTab());
    $('om_zs_batch')?.addEventListener('change', () => loadZeroItems());
    $('om_zs_site')?.addEventListener('change', () => loadZeroItems());
    $('om_zs_status')?.addEventListener('change', () => loadZeroItems());
    $('om_zs_search')?.addEventListener('input', () => {
      clearTimeout(state.zero.searchTimer);
      state.zero.searchTimer = setTimeout(() => loadZeroItems(), 350);
    });
    $('om_zs_cancel')?.addEventListener('click', () => $('om_zs_dialog')?.close());
    $('om_zs_save')?.addEventListener('click', saveZeroReply);
    $('om_stock_refresh')?.addEventListener('click', () => loadStock());
    $('om_stock_site')?.addEventListener('change', () => loadStock());
    $('om_stock_metric')?.addEventListener('click', (e) => {
      const btn = e.target instanceof Element ? e.target.closest('[data-om-stock-metric]') : null;
      if (!btn) return;
      setStockMetric(btn.dataset.omStockMetric);
    });
    $('om_health_mode')?.addEventListener('click', (e) => {
      const btn = e.target instanceof Element ? e.target.closest('[data-om-health-mode]') : null;
      if (!btn) return;
      const next = btn.dataset.omHealthMode === 'amount' ? 'amount' : 'pct';
      if (next === omHealthMode) return;
      omHealthMode = next;
      document.querySelectorAll('[data-om-health-mode]').forEach((b) => {
        const active = b.dataset.omHealthMode === next;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      if (omStockData) renderOmDiagHealth(omStockData);
    });
    bindTabs();
  }

  function initialTab() {
    const hash = window.location.hash;
    if (hash === '#zero') return 'tab_om_zero';
    if (hash === '#designated-sku' || hash === '#ds') return 'tab_om_dsku';
    if (hash === '#stock') return 'tab_om_stock';
    return 'tab_om_overview';
  }

  async function init() {
    bindEvents();
    mountChartExports();
    const name = new URLSearchParams(window.location.search).get('user');
    if (name && $('om_login_name')) $('om_login_name').value = name;
    await checkSession();
    if (state.user) {
      const tab = initialTab();
      if (tab !== 'tab_om_overview') activateTab(tab);
      else activateTab('tab_om_overview', { silent: true });
    }
  }

  // 供 om-designated-sku.js 使用
  window.omApp = {
    api: omApi,
    state,
    esc,
    fmtDate,
    fmtMoney,
    fmtRatio,
    fmtPt,
    deltaHtml,
    storeLabel,
    showAlert,
    refreshOverview,
    ensureCsrf,
  };

  init();
})();
