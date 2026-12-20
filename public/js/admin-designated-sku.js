/* Admin 指定 SKU 回覆：上載 Excel、批次進度、事項明細、直 link、匯出
   一個事項可包含多個 SKU；獨立模組，唔改 admin.js 既有流程。 */
(() => {
  const $ = (id) => document.getElementById(id);
  let csrf = null;
  let page = 1;
  let currentBatch = null;
  let currentMatters = [];
  const PAGE_SIZE_KEY = 'ndrf_admin_dsku_page_size';
  const MAX_LINES = 20;

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function setBox(id, html) {
    const el = $(id);
    if (el) el.innerHTML = html;
  }

  function alertHtml(type, message) {
    // 用 admin.css 的自訂 alert 顏色（唔依賴 CDN 的 Tabler class）
    const kind = type === 'danger' ? 'error' : type;
    return `<div class="alert ${kind}">${message}</div>`;
  }

  async function getCsrf(force = false) {
    if (force || !csrf) {
      const d = await fetch('/api/csrf', { credentials: 'same-origin' }).then((r) => r.json());
      csrf = d.token;
    }
    return csrf;
  }

  async function aFetch(url, opts = {}, retried = false) {
    const token = await getCsrf();
    const headers = { ...(opts.headers || {}), 'x-csrf-token': token };
    if (opts.body && !(opts.body instanceof FormData)) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, { ...opts, headers, credentials: 'same-origin' });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      // Cookie 過期／被其他分頁換過：重新取 token 再試一次（FormData 可以重用）
      if (res.status === 403 && !retried) {
        await getCsrf(true);
        return aFetch(url, opts, true);
      }
      const err = new Error(data?.error || `請求失敗 (${res.status})`);
      err.data = data;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function gFetch(url) {
    const res = await fetch(url, { credentials: 'same-origin' });
    const ct = res.headers.get('Content-Type') || '';
    if (!res.ok) {
      if (ct.includes('json')) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.error || `請求失敗 (${res.status})`);
      }
      throw new Error(`請求失敗 (${res.status})`);
    }
    if (ct.includes('json')) return res.json();
    return res.blob();
  }

  function pageSize() {
    const v = Number($('dsku_page_size')?.value || 20);
    return [20, 50, 100].includes(v) ? v : 20;
  }

  /** 事項類型：可自由輸入；留空時按「回覆內容」自動命名 */
  function matterTypeValue() {
    const typed = ($('dsku_matter_type')?.value || '').trim();
    if (typed) return typed;
    const mode = $('dsku_reply_mode')?.value || 'auto';
    if (mode === 'custom') return '自定欄位回覆';
    if (mode === 'mixed') return '年期 + 自定欄位';
    return 'stock_year_breakdown';
  }

  function fmtStock(value) {
    return value === null || value === undefined ? '<span class="text-secondary">未提供</span>' : esc(String(value));
  }

  function fmtLines(lines) {
    if (!Array.isArray(lines) || !lines.length) return '<span class="text-secondary">—</span>';
    return lines
      .map((l) => `<span class="dsku-line-chip"><b>${esc(l.year_code)}</b> × ${esc(String(l.qty))}</span>`)
      .join(' ');
  }

  function itemReply(item, matter) {
    if (item.status !== 'replied') return '<span class="text-danger small">未回覆</span>';
    const mode = (matter && matter.reply_mode) || 'stock_year';
    if (mode === 'safety') {
      const v = item.reply_values || {};
      if (v.f1 === '不同意') {
        return `<span class="dsku-line-chip">不同意</span>`
          + (v.f2 ? `<span class="dsku-line-chip">原因 <b>${esc(v.f2)}</b></span>` : '')
          + (v.f3 ? `<span class="dsku-line-chip">新 Safety <b>${esc(v.f3)}</b></span>` : '');
      }
      return '<span class="dsku-line-chip">同意</span>';
    }
    if (mode === 'custom') {
      return customReplySummary(item, matter);
    }
    const stockSummary = item.no_transfer
      ? '<span class="text-secondary small">無可調撥</span>'
      : `${fmtLines(item.lines)}<span class="text-secondary small">合計 ${item.reply_total ?? 0} 件</span>`;
    if (mode === 'mixed') {
      const fields = (matter && matter.reply_fields) || [];
      const values = item.reply_values || {};
      const hasCustom = fields.some((f) => values[f.key] !== undefined && values[f.key] !== null && String(values[f.key]) !== '');
      return hasCustom ? `${customReplySummary(item, matter)} ${stockSummary}` : stockSummary;
    }
    return stockSummary;
  }

  /** 自定欄位回覆摘要（全店回覆一次時用） */
  function customReplySummary(item, matter) {
    if (!item || item.status !== 'replied') return '<span class="text-danger small">未回覆</span>';
    const fields = (matter && matter.reply_fields) || [];
    const values = item.reply_values || {};
    const parts = fields
      .filter((f) => values[f.key])
      .map((f) => `<span class="dsku-line-chip">${esc(f.label)} <b>${esc(values[f.key])}</b></span>`);
    return parts.length ? parts.join(' ') : '<span class="text-secondary small">已回覆</span>';
  }

  function matterStatusTag(matter) {
    if (!matter.is_open) {
      return matter.status === 'replied'
        ? '<span class="badge-zs badge-zs-muted">已回覆 · 已封存</span>'
        : '<span class="badge-zs badge-zs-warn">未回覆 · 已截止</span>';
    }
    return matter.status === 'replied'
      ? '<span class="badge-zs badge-zs-ok">已回覆</span>'
      : '<span class="badge-zs badge-zs-warn">未回覆</span>';
  }

  function matterLink(code) {
    return `${location.origin}/portal/designated-sku.html?matter=${encodeURIComponent(code)}`;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  let toastTimer = null;
  function toast(message, ok = true) {
    let el = $('dsku_toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'dsku_toast';
      el.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:2000;max-width:380px;padding:12px 16px;border-radius:10px;font-size:13.5px;box-shadow:0 8px 24px rgba(15,23,42,.18);background:#0a5c36;color:#fff;';
      document.body.appendChild(el);
    }
    el.textContent = message;
    el.style.background = ok ? '#0a5c36' : '#b42318';
    el.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.display = 'none'; }, 2600);
  }

  /* ---------------- 總覽 KPI ---------------- */
  /* 版面與「90日零銷售 SKU 回覆 — 總覽」一致：總計／最新批次兩行，逐項拆開顯示，
     不再用四格大數字（批次數／事項數／已回覆／未回覆）。 */

  function kpiSub(text) {
    return text ? `<span class="zs-kpi-sub">${esc(text)}</span>` : '';
  }

  function scopeCell(label, sub) {
    return `<th scope="row" class="zs-kpi-scope">${esc(label)}${sub ? `<span class="zs-kpi-scope-sub">${esc(sub)}</span>` : ''}</th>`;
  }

  function rateText(replied, total) {
    if (!total) return '—';
    return `${Math.round((replied / total) * 1000) / 10}%`;
  }

  function summaryTableHtml(s) {
    // 所有回覆數字一律用「SKU 行」計（行口徑），細字才是事項數；
    // 一個事項要全部 SKU 都回覆（或標示無可調撥）才算該事項完成。
    const batchCount = Number(s.batch_count) || 0;
    const openBatch = Number(s.open_batch_count) || 0;
    const matters = Number(s.matter_count) || 0;
    const items = Number(s.item_count) || 0;
    const replied = Number(s.replied_count) || 0;
    const repliedItems = Number(s.replied_item_count) || 0;
    const openPending = Number(s.open_pending_count) || 0;
    const overdue = Number(s.overdue_count) || 0;
    const openPendingItems = Number(s.open_pending_item_count) || 0;
    const overdueItems = Number(s.overdue_item_count) || 0;
    const stores = Number(s.store_count) || 0;
    const storesPending = Number(s.pending_store_count) || 0;

    const totalRow = batchCount === 0
      ? `<tr>${scopeCell('總計', '暫無批次')}<td colspan="7" class="text-secondary">—</td></tr>`
      : `<tr>
      ${scopeCell('總計', `${batchCount} 個批次 · ${openBatch} 個未封存`)}
      <td>${matters}</td>
      <td>${items}</td>
      <td class="text-success">${repliedItems}${kpiSub(`${replied} 個事項`)}</td>
      <td class="text-danger">${openPendingItems}${kpiSub(openPending ? `${openPending} 個事項` : '')}</td>
      <td class="text-secondary">${overdueItems}${kpiSub(overdue ? `${overdue} 個事項` : '')}</td>
      <td>${rateText(repliedItems, items)}${kpiSub(`事項 ${rateText(replied, matters)}`)}</td>
      <td>${stores} / ${storesPending}</td>
    </tr>`;

    const lb = s.latest_batch;
    const lbItems = lb ? Number(lb.item_count) || 0 : 0;
    const lbRepliedItems = lb ? Number(lb.replied_item_count) || 0 : 0;
    const lbPendingItems = lb ? Number(lb.pending_item_count) || 0 : 0;
    const latestRow = lb
      ? `<tr class="zs-kpi-latest">
      ${scopeCell('最新批次', `${lb.batch_code} · ${lb.is_open ? '開放中' : (lb.is_expired ? '已逾期' : '已封存')}`)}
      <td>${lb.matter_count}</td>
      <td>${lbItems}</td>
      <td class="text-success">${lbRepliedItems}${kpiSub(`${lb.replied_count} 個事項`)}</td>
      <td class="text-danger">${lb.is_open ? lbPendingItems : '—'}${kpiSub(lb.is_open && lb.pending_count ? `${lb.pending_count} 個事項` : '')}</td>
      <td class="text-secondary">${lb.is_open ? '—' : lbPendingItems}${kpiSub(!lb.is_open && lb.pending_count ? `${lb.pending_count} 個事項` : '')}</td>
      <td>${rateText(lbRepliedItems, lbItems)}${kpiSub(`事項 ${rateText(lb.replied_count, lb.matter_count)}`)}</td>
      <td>${lb.store_count} / ${lb.is_open ? lb.pending_store_count : '—'}</td>
    </tr>`
      : `<tr class="zs-kpi-latest">${scopeCell('最新批次', '暫無批次')}<td colspan="7" class="text-secondary">—</td></tr>`;

    return `<div class="zs-kpi-table-wrap">
      <table class="zs-kpi-table">
        <thead>
          <tr>
            <th scope="col" class="zs-kpi-scope">範圍</th>
            <th scope="col">事項數</th>
            <th scope="col">SKU 行數</th>
            <th scope="col">已回覆<small>SKU 行</small></th>
            <th scope="col">未回覆<small>可回覆 · SKU 行</small></th>
            <th scope="col">逾期未回覆<small>已封存 / 已截止 · SKU 行</small></th>
            <th scope="col">回覆率<small>按 SKU 行（細字為事項）</small></th>
            <th scope="col">店舖<small>涉及 / 待回覆</small></th>
          </tr>
        </thead>
        <tbody>${totalRow}${latestRow}</tbody>
      </table>
    </div>
    <p class="hint mb-0 mt-2">回覆率 = 已回覆 SKU 行 ÷ SKU 行總數。一個事項要全部 SKU 回覆或標示「無可調撥」才算完成，所以細字的事項完成率會低於行回覆率。批次已封存或已過截止時間仍未回覆的 SKU 行列作「逾期未回覆」，不計入可回覆待辦。</p>`;
  }

  async function loadSummary() {
    const targets = [
      { box: $('dsku_kpi'), note: $('dsku_kpi_note'), error: 'dsku_kpi_error' },
      { box: $('ov_dsku_kpi'), note: $('ov_dsku_kpi_note'), error: 'ov_dsku_kpi_error' },
    ].filter((t) => t.box);
    if (!targets.length) return;
    try {
      const s = await gFetch('/api/admin/designated-sku/summary');
      const html = summaryTableHtml(s);
      targets.forEach(({ box, note, error }) => {
        box.innerHTML = html;
        if (note) note.textContent = '即時統計全部批次';
        setBox(error, '');
      });
    } catch (err) {
      targets.forEach(({ error }) => setBox(error, alertHtml('danger', esc(err.message))));
    }
    // 待回覆店舖面板只在指定 SKU 分頁出現，首頁刷新時不浪費一支 API
    if (globalThis.__adminActiveTab === 'designated-sku') loadPendingOm();
  }

  /* ---------------- 待回覆店舖（按 OM） ---------------- */
  /* 對照零銷售統計面板：只計仍可回覆的事項，OM 跟隨最後上載的存貨報表；
     點「查看店舖」下鑽，列出該 OM 每間未回覆店舖及其直 link。 */
  let pendingOm = '';

  function hideOmStores() {
    pendingOm = '';
    const wrap = $('dsku_om_stores_wrap');
    if (wrap) wrap.hidden = true;
  }

  async function loadPendingOm() {
    const body = $('dsku_om_body');
    if (!body) return;
    const note = $('dsku_om_note');
    try {
      const data = await gFetch('/api/admin/designated-sku/pending-stores');
      setBox('dsku_om_error', '');
      const rows = data.by_om || [];
      const stores = rows.reduce((n, r) => n + (Number(r.stores_pending) || 0), 0);
      const items = rows.reduce((n, r) => n + (Number(r.pending_items) || 0), 0);
      if (note) note.textContent = rows.length ? `${stores} 間店待回覆 · ${items} 個 SKU 行` : '暫無待回覆';
      if (!rows.length) {
        body.innerHTML = '<tr><td colspan="4" class="text-center text-secondary">目前沒有待回覆店舖（已封存／已截止的不計）</td></tr>';
        hideOmStores();
        return;
      }
      body.innerHTML = rows.map((r) => `<tr>
        <td><b>${esc(r.om)}</b><div class="text-secondary small">共 ${r.stores_total ?? 0} 間店</div></td>
        <td class="text-end text-danger"><b>${r.stores_pending ?? 0}</b></td>
        <td class="text-end text-danger"><b>${r.pending_items ?? 0}</b></td>
        <td><button class="btn btn-sm${pendingOm === r.om ? ' btn-primary' : ''}" data-dsku-om="${esc(r.om)}">查看店舖</button></td>
      </tr>`).join('');
      body.querySelectorAll('[data-dsku-om]').forEach((btn) => {
        btn.addEventListener('click', () => { pendingOm = btn.dataset.dskuOm || ''; loadOmStores(); });
      });
      if (pendingOm) {
        if (rows.some((r) => r.om === pendingOm)) loadOmStores(true);
        else hideOmStores();
      }
    } catch (err) {
      if (note) note.textContent = '載入失敗';
      body.innerHTML = `<tr><td colspan="4" class="text-center text-danger">${esc(err.message)}</td></tr>`;
    }
  }

  async function loadOmStores(keep) {
    const wrap = $('dsku_om_stores_wrap');
    const title = $('dsku_om_stores_title');
    const body = $('dsku_om_stores_body');
    if (!wrap || !body) return;
    if (!pendingOm) { wrap.hidden = true; return; }
    wrap.hidden = false;
    if (title) title.innerHTML = `OM「<b>${esc(pendingOm)}</b>」待回覆店舖 <span class="text-secondary">（載入中…）</span>`;
    body.innerHTML = '<tr><td colspan="5" class="text-center text-secondary">載入中…</td></tr>';
    try {
      const qs = new URLSearchParams({ om: pendingOm });
      const data = await gFetch(`/api/admin/designated-sku/pending-stores?${qs.toString()}`);
      const rows = data.stores || [];
      if (title) {
        title.innerHTML = `OM「<b>${esc(pendingOm)}</b>」待回覆店舖（<b>${rows.length}</b> 間） <button class="btn btn-sm ms-2" id="dsku_om_close" type="button">收起</button>`;
        $('dsku_om_close')?.addEventListener('click', () => { hideOmStores(); loadPendingOm(); });
      }
      if (!rows.length) {
        body.innerHTML = '<tr><td colspan="5" class="text-center text-secondary">此 OM 已全部回覆完成</td></tr>';
        return;
      }
      body.innerHTML = rows.map((r) => `<tr>
        <td><b>${esc(r.site_code)}</b></td>
        <td>${esc(r.shop || '—')}</td>
        <td><b class="dsku-code">${esc(r.matter_code)}</b><div class="text-secondary small">${esc(r.batch_code)}${r.due_at ? ` · 截止 ${esc(r.due_at)}` : ''}</div></td>
        <td class="text-end"><b class="text-danger">${r.pending_items}</b><span class="text-secondary"> / ${r.total_items}</span></td>
        <td><button class="btn btn-sm btn-outline-primary" data-dsku-copy="${esc(r.matter_code)}" type="button">複製直 link</button></td>
      </tr>`).join('');
      body.querySelectorAll('[data-dsku-copy]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const ok = await copyText(matterLink(btn.dataset.dskuCopy));
          toast(ok ? '已複製直 link' : '複製失敗，請手動複製', ok);
        });
      });
      if (!keep) wrap.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      if (title) title.textContent = `OM「${pendingOm}」待回覆店舖`;
      body.innerHTML = `<tr><td colspan="5" class="text-center text-danger">${esc(err.message)}</td></tr>`;
    }
  }

  /* ---------------- 批次列表 ---------------- */

  function fillBatchSelects(options) {
    const exp = $('dsku_exp_batch');
    if (exp) {
      const keep = exp.value;
      exp.innerHTML = '<option value="">全部批次</option>' + options
        .map((b) => `<option value="${esc(b.id)}">${esc(b.batch_code)} — ${esc(b.subject)}</option>`)
        .join('');
      if (keep && options.some((b) => b.id === keep)) exp.value = keep;
    }
  }

  async function loadBatches(resetPage = false) {
    if (resetPage) page = 1;
    const body = $('dsku_batches_body');
    if (!body) return;
    try {
      const params = new URLSearchParams({ page: String(page), page_size: String(pageSize()) });
      const data = await aFetch(`/api/admin/designated-sku/batches?${params.toString()}`);
      const pages = Number(data.total_pages) || 0;
      if (pages > 0 && Number(data.page) > pages) {
        page = pages;
        return loadBatches();
      }
      page = Number(data.page) || 1;
      fillBatchSelects(data.batch_options || []);
      const rows = data.batches || [];
      if (!rows.length) {
        body.innerHTML = '<tr><td colspan="8" class="text-center text-secondary">暫無批次，請先上載 Excel 建立事項。</td></tr>';
      } else {
        body.innerHTML = rows.map((b) => {
          const status = b.is_open
            ? '<span class="badge-zs badge-zs-ok">開放中</span>'
            : b.is_expired
              ? `<span class="badge-zs badge-zs-warn">已逾期</span><div class="text-secondary small">截止 ${esc(b.due_at || '')}</div>`
              : `<span class="badge-zs badge-zs-muted">已封存</span><div class="text-secondary small">${esc(b.closed_at || '')}</div>`;
          const optional = [
            b.due_at ? `截止 ${b.due_at}（香港時間）` : '',
            b.reference ? `參考 ${b.reference}` : '',
          ].filter(Boolean).join(' ｜ ');
          // 店舖口徑：同一批次同一店舖只有一個事項，所以「已完成店舖」＝該店全部 SKU 都已回覆
          const stores = Number(b.store_count) || 0;
          const storesDone = Number(b.replied_store_count) || 0;
          const storesPending = Number(b.pending_store_count) || 0;
          const storeRate = stores ? Math.round((storesDone / stores) * 1000) / 10 : 0;
          return `<tr>
            <td><b class="dsku-code">${esc(b.batch_code)}</b><div class="text-secondary small">${esc(b.created_by)}</div></td>
            <td><b>${esc(b.subject)}</b>${optional ? `<div class="text-secondary small">${esc(optional)}</div>` : ''}${b.warn_count ? `<div class="text-warning small">${b.warn_count} 個匯入提示</div>` : ''}</td>
            <td class="text-end">${b.matter_count ?? 0}</td>
            <td class="text-end">${b.reply_scope === 'matter' ? '—' : b.row_count}</td>
            <td class="text-end">
              <span class="text-success">${storesDone}</span><span class="text-secondary"> / </span><span class="${b.is_open && storesPending ? 'text-danger' : 'text-secondary'}">${storesPending}</span>
              <div class="text-secondary small">共 ${stores} 間 · ${storeRate}% 已覆</div>
            </td>
            <td>${status}</td>
            <td class="text-secondary small">${esc(b.created_at)}</td>
            <td><div class="d-flex gap-1 flex-wrap">
              <button class="btn btn-sm" data-dsku-view="${esc(b.id)}">明細</button>
              <a class="btn btn-sm btn-outline-primary" href="/api/admin/designated-sku/export?batch_id=${encodeURIComponent(b.id)}">匯出</a>
              ${b.is_open
                ? `<button class="btn btn-sm btn-outline-secondary" data-dsku-close="${esc(b.id)}" data-code="${esc(b.batch_code)}">封存</button>`
                : `<button class="btn btn-sm btn-outline-primary" data-dsku-reopen="${esc(b.id)}" data-code="${esc(b.batch_code)}">重開</button>`}
              <button class="btn btn-sm btn-outline-danger" data-dsku-del="${esc(b.id)}" data-code="${esc(b.batch_code)}" data-rows="${b.matter_count ?? 0}">刪除</button>
            </div></td></tr>`;
        }).join('');
        body.querySelectorAll('[data-dsku-view]').forEach((btn) => {
          btn.addEventListener('click', () => openBatch(btn.dataset.dskuView));
        });
        body.querySelectorAll('[data-dsku-close]').forEach((btn) => {
          btn.addEventListener('click', () => toggleBatch(btn.dataset.dskuClose, 'close', btn.dataset.code));
        });
        body.querySelectorAll('[data-dsku-reopen]').forEach((btn) => {
          btn.addEventListener('click', () => toggleBatch(btn.dataset.dskuReopen, 'reopen', btn.dataset.code));
        });
        body.querySelectorAll('[data-dsku-del]').forEach((btn) => {
          btn.addEventListener('click', () => removeBatch(btn.dataset.dskuDel, btn.dataset.code, btn.dataset.rows));
        });
      }
      AdminPager.render({
        nav: $('dsku_page_numbers'),
        range: $('dsku_page_range'),
        page,
        total: data.total,
        pageSize: pageSize(),
        onPage: (p) => { page = p; loadBatches(); },
        unit: '個批次',
      });
      setBox('dsku_batch_error', '');
    } catch (err) {
      setBox('dsku_batch_error', alertHtml('danger', esc(err.message)));
    }
  }

  async function toggleBatch(id, action, code) {
    const verb = action === 'close' ? '封存' : '重開';
    if (action === 'close' && !confirm(`確定封存批次「${code}」？封存後店舖只可查閱，不能再提交回覆。`)) return;
    try {
      const result = await aFetch(`/api/admin/designated-sku/batches/${id}/${action}`, { method: 'PUT', body: '{}' });
      toast(`已${verb}批次 ${code}`);
      if (action === 'reopen' && result?.dueAtPassed) {
        toast('已重開，但截止時間已過 — 店舖仍不能提交，請「編輯批次資料」延長截止時間', false);
      }
      await loadBatches();
      await loadSummary();
      if (currentBatch && currentBatch.id === id) await openBatch(id, { silent: true });
    } catch (err) {
      setBox('dsku_batch_error', alertHtml('danger', esc(err.message)));
    }
  }

  async function removeBatch(id, code, matters) {
    if (!confirm(`確定刪除批次「${code}」（${matters} 個事項）？此操作會一併刪除所有已提交回覆，無法復原。`)) return;
    try {
      await aFetch(`/api/admin/designated-sku/batches/${id}`, { method: 'DELETE' });
      if (currentBatch && currentBatch.id === id) closeDetail();
      toast(`已刪除批次 ${code}`);
      await loadBatches();
      await loadSummary();
    } catch (err) {
      setBox('dsku_batch_error', alertHtml('danger', esc(err.message)));
    }
  }

  /* ---------------- 批次明細 ---------------- */

  function closeDetail() {
    currentBatch = null;
    currentMatters = [];
    $('dsku_detail_card').hidden = true;
  }

  function renderDetailMeta(batch) {
    const bits = [
      `<b class="dsku-code">${esc(batch.batch_code)}</b>`,
      `<b>${esc(batch.subject)}</b>`,
      batch.is_open
        ? '<span class="badge-zs badge-zs-ok">開放中</span>'
        : batch.is_expired
          ? '<span class="badge-zs badge-zs-warn">已逾期</span>'
          : '<span class="badge-zs badge-zs-muted">已封存</span>',
      `${batch.matter_count} 個事項 / ${batch.reply_scope === 'matter' ? '全店回覆一次' : `${batch.row_count} 個 SKU`}`,
      `店舖 <b class="text-success">${batch.replied_store_count ?? 0}</b> 間已覆 / <b class="${batch.is_open && batch.pending_store_count ? 'text-danger' : 'text-secondary'}">${batch.pending_store_count ?? 0}</b> 間未覆（共 ${batch.store_count} 間）`,
      `建立：${esc(batch.created_by)} ${esc(batch.created_at)}`,
    ];
    // 預留欄位：空白時自動隱藏
    if (batch.due_at) bits.push(`截止：<b>${esc(batch.due_at)}</b>（香港時間）`);
    if (batch.reference) bits.push(`參考編號：${esc(batch.reference)}`);
    let html = `<div>${bits.join(' ｜ ')}</div>`;
    if (batch.instructions) {
      html += `<div class="mt-2 dsku-note"><b>事項說明</b><div>${esc(batch.instructions).replace(/\n/g, '<br>')}</div></div>`;
    }
    if (batch.note) {
      html += `<div class="mt-1 dsku-note dsku-note--internal"><b>內部備註</b><div>${esc(batch.note).replace(/\n/g, '<br>')}</div></div>`;
    }
    // 回覆內容：模式／層級／自定欄位
    const mode = batch.reply_mode || 'stock_year';
    const fields = batch.reply_fields || [];
    const safety = mode === 'safety';
    const modeText = safety
      ? 'Safety 調整（同意／不同意）'
      : mode === 'custom' ? '自定欄位' : mode === 'mixed' ? '年期 + 自定欄位' : '年期／可調撥件數';
    const scopeText = batch.reply_scope === 'matter' ? '全店回覆一次' : '逐個 SKU 回覆';
    html += `<div class="mt-2 dsku-fields-meta"><b>回覆內容</b>：${modeText}｜${scopeText}`
      + (safety ? '｜固定 3 欄（回覆／原因／新 Safety）' : (fields.length ? `｜欄位 <b>${fields.length}</b> / 10` : ''))
      + '</div>';
    if (fields.length && !safety) {
      html += `<div class="dsku-field-chips">${fields.map((f) => `<span class="dsku-field-chip">${esc(f.label)}${f.required ? '<b class="text-danger">*</b>' : ''}<em>${f.type === 'number' ? '數字' : f.type === 'choice' ? '單選' : '文字'}</em></span>`).join('')}</div>`;
    }
    $('dsku_detail_meta').innerHTML = html;
  }

  async function loadMatters(opts = {}) {
    if (!currentBatch) return;
    const body = $('dsku_items_body');
    if (!body) return;
    body.innerHTML = '<tr><td colspan="7" class="text-center text-secondary">載入中…</td></tr>';
    try {
      const params = new URLSearchParams();
      const site = ($('dsku_filter_site').value || '').trim();
      const status = $('dsku_filter_status').value;
      if (site) params.set('site_code', site);
      if (status) params.set('status', status);
      const qs = params.toString() ? `?${params.toString()}` : '';
      const data = await aFetch(`/api/admin/designated-sku/batches/${currentBatch.id}/matters${qs}`);
      currentBatch = { ...data.batch };
      currentMatters = data.matters || [];
      renderDetailMeta(currentBatch);
      renderMatters();
      setBox('dsku_items_error', '');
    } catch (err) {
      body.innerHTML = '<tr><td colspan="7" class="text-center text-secondary">載入失敗</td></tr>';
      setBox('dsku_items_error', alertHtml('danger', esc(err.message)));
    }
  }

  function renderMatters() {
    const body = $('dsku_items_body');
    if (!body) return;
    if (!currentMatters.length) {
      body.innerHTML = '<tr><td colspan="7" class="text-center text-secondary">沒有符合條件的事項。</td></tr>';
      return;
    }
    body.innerHTML = currentMatters.map((matter) => {
      const shopLevel = matter.reply_scope === 'matter';
      const skuRows = shopLevel
        ? `<div class="dsku-sku-row">
            <div class="dsku-sku-row-head"><b>本店回覆</b><span>${(matter.reply_fields || []).length} 個自定欄位</span></div>
            <div class="dsku-sku-row-reply">${customReplySummary((matter.items || [])[0], matter)}</div>
          </div>`
        : (matter.items || []).map((item) => `
        <div class="dsku-sku-row">
          <div class="dsku-sku-row-head"><b class="dsku-code">${esc(item.sku)}</b><span>${esc(item.description || '')}</span><em>存貨 ${fmtStock(item.stock_qty)}</em></div>
          <div class="dsku-sku-row-reply">${itemReply(item, matter)}</div>
          <div class="dsku-sku-row-actions">
            <button class="btn btn-sm btn-outline-primary" data-dsku-edit-item="${esc(item.id)}" data-matter="${esc(matter.id)}">編輯</button>
            <button class="btn btn-sm btn-outline-danger" data-dsku-del-item="${esc(item.id)}" data-sku="${esc(item.sku)}">移除</button>
          </div>
        </div>`).join('');
      const adminNote = (matter.items || []).some((it) => it.admin_edited_at)
        ? `<div class="text-warning small">管理員於 ${esc((matter.items.find((it) => it.admin_edited_at) || {}).admin_edited_at || '')} 修改</div>`
        : '';
      return `<tr>
        <td><b class="dsku-code">${esc(matter.matter_code)}</b><div class="text-secondary small">${esc(matter.batch_code)}</div></td>
        <td>${esc(matter.site_code)}</td>
        <td>${esc(matter.shop || '')}</td>
        <td><div class="dsku-sku-list">${skuRows}</div></td>
        <td>${matterStatusTag(matter)}<div class="text-secondary small">${shopLevel ? (matter.status === 'replied' ? '本店回覆已提交' : '本店回覆未提交') : `${matter.replied_item_count} / ${matter.item_count} 個 SKU`}</div></td>
        <td class="text-secondary small">${matter.replied_by ? `${esc(matter.replied_by)}<div>${esc(matter.replied_at || '')}</div>` : '—'}${adminNote}</td>
        <td><div class="d-flex gap-1 flex-wrap">
          <button class="btn btn-sm btn-outline-primary" data-dsku-edit-reply="${esc(matter.id)}">${matter.status === 'replied' ? '編輯回覆' : '代回覆'}</button>
          <button class="btn btn-sm btn-outline-primary" data-dsku-copy="${esc(matter.matter_code)}">複製連結</button>
          <a class="btn btn-sm" href="${esc(matterLink(matter.matter_code))}" target="_blank" rel="noopener">開啟</a>
          <button class="btn btn-sm btn-outline-danger" data-dsku-del-matter="${esc(matter.id)}" data-code="${esc(matter.matter_code)}">刪除</button>
        </div></td></tr>`;
    }).join('');
    body.querySelectorAll('[data-dsku-edit-reply]').forEach((btn) => {
      btn.addEventListener('click', () => openAdminReply(btn.dataset.dskuEditReply, btn));
    });
    body.querySelectorAll('[data-dsku-copy]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const ok = await copyText(matterLink(btn.dataset.dskuCopy));
        toast(ok ? `已複製 ${btn.dataset.dskuCopy} 的直 link` : '複製失敗，請手動複製網址', ok);
      });
    });
    body.querySelectorAll('[data-dsku-del-matter]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const code = btn.dataset.code;
        if (!confirm(`確定刪除事項「${code}」？事項內所有 SKU 的回覆會一併刪除。`)) return;
        try {
          await aFetch(`/api/admin/designated-sku/batches/${currentBatch.id}/matters/${btn.dataset.dskuDelMatter}`, { method: 'DELETE' });
          toast(`已刪除事項 ${code}`);
          await loadMatters();
          await loadBatches();
          await loadSummary();
        } catch (err) {
          setBox('dsku_items_error', alertHtml('danger', esc(err.message)));
        }
      });
    });
    body.querySelectorAll('[data-dsku-edit-item]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const matter = currentMatters.find((m) => m.id === btn.dataset.matter);
        const item = (matter?.items || []).find((it) => it.id === btn.dataset.dskuEditItem);
        if (!item || !matter) return;
        openItemModal({ mode: 'edit', item, matter });
      });
    });
    body.querySelectorAll('[data-dsku-del-item]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const sku = btn.dataset.sku;
        if (!confirm(`確定移除 SKU「${sku}」？此 SKU 的回覆會一併刪除；若該事項再無其他 SKU，事項亦會移除。`)) return;
        try {
          await aFetch(`/api/admin/designated-sku/batches/${currentBatch.id}/items/${btn.dataset.dskuDelItem}`, { method: 'DELETE' });
          toast(`已移除 SKU ${sku}`);
          await loadMatters();
          await loadBatches();
          await loadSummary();
        } catch (err) {
          setBox('dsku_items_error', alertHtml('danger', esc(err.message)));
        }
      });
    });
  }

  async function openBatch(id, opts = {}) {
    try {
      const data = await aFetch(`/api/admin/designated-sku/batches/${id}/matters`);
      currentBatch = data.batch;
      currentMatters = data.matters || [];
      $('dsku_detail_card').hidden = false;
      $('dsku_detail_title').textContent = `事項明細 — ${data.batch.batch_code}`;
      $('dsku_detail_export').href = `/api/admin/designated-sku/export?batch_id=${encodeURIComponent(id)}`;
      $('dsku_filter_site').value = '';
      $('dsku_filter_status').value = '';
      renderDetailMeta(currentBatch);
      renderMatters();
      if (!opts.silent) $('dsku_detail_card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      setBox('dsku_batch_error', alertHtml('danger', esc(err.message)));
    }
  }

  /* ---------------- 管理員代店舖回覆（多個 SKU） ---------------- */

  function lockBodyScroll() {
    document.body.classList.add('zs-modal-open');
  }

  function unlockBodyScroll() {
    if (!document.querySelector('#dsku_edit_reply_overlay')) {
      document.body.classList.remove('zs-modal-open');
    }
  }

  /** 舊版 admin.css 未載入新規則時，仍確保彈出視窗置中顯示 */
  function applyModalFallback(overlay) {
    overlay.style.position = 'fixed';
    overlay.style.inset = '0';
    overlay.style.background = 'rgba(0,0,0,.45)';
    overlay.style.display = 'flex';
    overlay.style.alignItems = 'center';
    overlay.style.justifyContent = 'center';
    overlay.style.zIndex = '1056';
    overlay.style.padding = '16px';
    const box = overlay.querySelector('.modal-box');
    if (box) {
      box.style.background = '#fff';
      box.style.borderRadius = '12px';
      box.style.padding = '26px';
      box.style.maxWidth = '640px';
      box.style.width = '100%';
      box.style.boxShadow = '0 10px 30px rgba(0,0,0,.25)';
      box.style.maxHeight = 'calc(100vh - 48px)';
      box.style.overflowY = 'auto';
      box.style.boxSizing = 'border-box';
    }
  }

  /** 與後端 normalizeYearCode 相同：MMYY，月份 01–12 */
  function normalizeYear(raw) {
    const text = String(raw ?? '').trim();
    if (!text) return null;
    const compact = text.replace(/[\s/\-.]/g, '');
    if (!/^\d{1,4}$/.test(compact)) return null;
    let mm;
    let yy;
    if (compact.length === 4) {
      mm = compact.slice(0, 2);
      yy = compact.slice(2);
    } else if (compact.length === 3) {
      mm = `0${compact.slice(0, 1)}`;
      yy = compact.slice(1);
    } else {
      return null;
    }
    const month = Number(mm);
    if (!Number.isInteger(month) || month < 1 || month > 12) return null;
    return `${mm}${yy}`;
  }

  function addAdminLine(wrap, line = {}) {
    if (wrap.querySelectorAll('[data-line]').length >= MAX_LINES) return;
    const row = document.createElement('div');
    row.className = 'dsku-line';
    row.setAttribute('data-line', '');
    row.innerHTML = `<input class="form-control dsku-year" type="text" inputmode="numeric" autocomplete="off" maxlength="5" placeholder="0827" aria-label="貨品年期 MMYY" value="${line.year_code ? esc(line.year_code) : ''}">
      <input class="form-control dsku-qty" type="number" inputmode="numeric" min="1" max="9999" step="1" placeholder="1" aria-label="可調撥件數" value="${line.qty ? esc(String(line.qty)) : ''}">
      <button class="btn dsku-remove" type="button" aria-label="移除這一個年期">✕</button>`;
    wrap.appendChild(row);
    row.querySelector('.dsku-remove').addEventListener('click', () => {
      const section = wrap.closest('[data-item]');
      if (wrap.querySelectorAll('[data-line]').length <= 1) {
        row.querySelector('.dsku-year').value = '';
        row.querySelector('.dsku-qty').value = '';
      } else {
        row.remove();
      }
      if (section) updateSectionTotal(section);
      else updateAdminTotal();
    });
    row.querySelectorAll('input').forEach((input) => input.addEventListener('input', () => {
      const section = wrap.closest('[data-item]');
      if (section) updateSectionTotal(section);
      else updateAdminTotal();
    }));
  }

  function sectionLines(section) {
    return Array.from(section.querySelectorAll('[data-line]'));
  }

  function sectionTotal(section) {
    let total = 0;
    for (const row of sectionLines(section)) {
      const qty = Number(row.querySelector('.dsku-qty').value);
      if (Number.isFinite(qty) && qty > 0) total += qty;
    }
    return total;
  }

  function updateSectionTotal(section) {
    if (!section) return;
    const stock = Number(section.dataset.stock);
    const hasStock = section.dataset.stock !== '';
    const checkbox = section.querySelector('.dsku-no-transfer');
    const box = section.querySelector('.dsku-sku-total');
    if (!checkbox || !box) { updateAdminTotal(); return; }
    const noTransfer = checkbox.checked;
    if (noTransfer) {
      box.classList.remove('dsku-total--over');
      box.innerHTML = '無可調撥件數（合計 0 件）';
    } else {
      const total = sectionTotal(section);
      const over = hasStock && total > stock;
      box.classList.toggle('dsku-total--over', over);
      box.innerHTML = `合計 <b>${total}</b> 件${hasStock ? `｜存貨 <b>${stock}</b> 件` : ''}` +
        (over ? ` <span class="text-danger">超出 ${total - stock} 件</span>` : '');
    }
    updateAdminTotal();
  }

  function updateAdminTotal() {
    const wrap = $('dsku_admin_sections');
    if (!wrap) return;
    const box = $('dsku_admin_total');
    if (!box) return;
    if (currentBatch && currentBatch.reply_mode === 'safety') {
      const sections = Array.from(wrap.querySelectorAll('[data-item]'));
      const answered = sections.filter((section) => {
        const select = section.querySelector('.dsku-cf-input[data-field="f1"]');
        return select && String(select.value || '').trim() !== '';
      }).length;
      box.innerHTML = `已選擇 <b>${answered}</b> / ${sections.length} 個 SKU`;
      return;
    }
    if (currentBatch && currentBatch.reply_mode === 'custom') {
      const inputs = Array.from(wrap.querySelectorAll('.dsku-cf-input'));
      const filled = inputs.filter((el) => String(el.value || '').trim() !== '').length;
      box.innerHTML = `已填 <b>${filled}</b> / ${inputs.length} 個回覆欄位`;
      return;
    }
    let total = 0;
    wrap.querySelectorAll('[data-item]').forEach((section) => {
      const checkbox = section.querySelector('.dsku-no-transfer');
      if (!checkbox || !checkbox.checked) total += sectionTotal(section);
    });
    box.innerHTML = `合計 <b>${total}</b> 件`;
  }

  /** 自定回覆欄位（後台代填用；欄位由批次定義） */
  function adminFieldGrid(item, matter) {
    const fields = (matter && matter.reply_fields) || [];
    if (!fields.length) return '';
    const values = (item && item.reply_values) || {};
    const cells = fields.map((field) => {
      const value = values[field.key] === null || values[field.key] === undefined ? '' : String(values[field.key]);
      let control;
      if (field.type === 'number') {
        control = `<input class="form-control dsku-cf-input" data-field="${esc(field.key)}" type="number" min="0" step="any" inputmode="decimal" value="${esc(value)}" placeholder="${esc(field.hint || '')}">`;
      } else if (field.type === 'choice') {
        const options = (field.options && field.options.length ? field.options : ['是', '否'])
          .map((o) => `<option value="${esc(o)}"${o === value ? ' selected' : ''}>${esc(o)}</option>`).join('');
        control = `<select class="form-select dsku-cf-input" data-field="${esc(field.key)}"><option value="">請選擇</option>${options}</select>`;
      } else {
        control = `<input class="form-control dsku-cf-input" data-field="${esc(field.key)}" type="text" maxlength="300" value="${esc(value)}" placeholder="${esc(field.hint || '')}">`;
      }
      return `<label class="dsku-cf"><span class="dsku-cf-label">${esc(field.label)}${field.required ? '<span class="text-danger">*</span>' : ''}</span>${control}</label>`;
    }).join('');
    return `<div class="dsku-cf-grid">${cells}</div>`;
  }

  function buildAdminSkuSection(item) {
    const section = document.createElement('section');
    section.className = 'dsku-sku';
    section.setAttribute('data-item', item.id);
    section.dataset.stock = item.stock_qty === null || item.stock_qty === undefined ? '' : String(item.stock_qty);
    const matter = currentMatters.find((m) => m.id === item.matter_id);
    const shopLevel = Boolean(matter && matter.reply_scope === 'matter');
    const mode = (matter && matter.reply_mode) || 'stock_year';

    const head = shopLevel
      ? `<div class="dsku-sku-head">
          <div><b>本店回覆</b> <span>適用於此事項的 ${matter.item_count} 個 SKU</span></div>
        </div>`
      : `<div class="dsku-sku-head">
          <div><b class="dsku-code">${esc(item.sku)}</b> <span>${esc(item.description || '')}</span></div>
          <div class="text-secondary small">存貨 ${fmtStock(item.stock_qty)}</div>
        </div>`;

    const fieldOnly = mode === 'custom' || mode === 'safety';
    const linesBlock = fieldOnly ? '' : `
      <div class="dsku-editor">
        <div class="dsku-lines-head"><span>貨品年期 (MMYY)</span><span>可調撥件數</span><span></span></div>
        <div class="dsku-lines"></div>
        <button class="btn btn-sm dsku-add-line" type="button" data-add>＋ 新增年期</button>
      </div>
      <label class="dsku-none"><input type="checkbox" class="dsku-no-transfer"> 此 SKU 無可調撥件數</label>
      <div class="dsku-total dsku-sku-total"></div>`;

    section.innerHTML = head + adminFieldGrid(item, matter) + linesBlock + `
      <label class="dsku-sku-note-label" for="dsku_note_${esc(item.id)}">備註（選填）</label>
      <input class="form-control dsku-sku-note" id="dsku_note_${esc(item.id)}" type="text" maxlength="2000" placeholder="例如：店舖 email 補交、陳列品…" value="${esc(item.reply_note || '')}">
    `;

    section.querySelectorAll('.dsku-cf-input').forEach((input) => {
      input.addEventListener('input', updateAdminTotal);
      input.addEventListener('change', updateAdminTotal);
    });

    if (fieldOnly) {
      updateAdminTotal();
      return section;
    }

    const wrap = section.querySelector('.dsku-lines');
    (item.lines && item.lines.length ? item.lines : [{}]).forEach((line) => addAdminLine(wrap, line));
    section.querySelector('[data-add]').addEventListener('click', () => {
      addAdminLine(wrap, {});
      updateSectionTotal(section);
    });
    const checkbox = section.querySelector('.dsku-no-transfer');
    checkbox.checked = item.no_transfer === true;
    checkbox.addEventListener('change', () => {
      const editor = section.querySelector('.dsku-editor');
      editor.hidden = checkbox.checked;
      section.classList.toggle('is-no-transfer', checkbox.checked);
      updateSectionTotal(section);
    });
    if (checkbox.checked) {
      section.querySelector('.dsku-editor').hidden = true;
      section.classList.add('is-no-transfer');
    }
    updateSectionTotal(section);
    return section;
  }

  function openAdminReply(matterId, triggerBtn) {
    const matter = currentMatters.find((m) => m.id === matterId);
    if (!matter) return;
    if (document.getElementById('dsku_edit_reply_overlay')) return;
    const entering = matter.status !== 'replied';
    const overlay = document.createElement('div');
    overlay.id = 'dsku_edit_reply_overlay';
    overlay.innerHTML = `<div class="modal-box" role="dialog" aria-modal="true" aria-label="${entering ? '代店舖輸入回覆' : '編輯店舖回覆'}">
      <h3>${entering ? '代店舖輸入回覆' : '編輯店舖回覆'}</h3>
      <p class="text-secondary small" style="margin:6px 0">
        事項：<b class="dsku-code">${esc(matter.matter_code)}</b>｜${esc(matter.site_code)} ${esc(matter.shop || '')}｜${matter.reply_scope === 'matter' ? '全店回覆一次' : `${matter.item_count} 個 SKU`}｜${matter.is_open ? '批次開放中' : '<b class="text-warning">批次已封存</b>'}
        ${matter.replied_by ? `<br>原回覆人：${esc(matter.replied_by)}${matter.replied_at ? `（${esc(matter.replied_at)}）` : ''}` : ''}
      </p>
      <div id="dsku_admin_sections"></div>
      <div id="dsku_admin_total" class="dsku-total"></div>
      <p class="text-secondary small" style="margin:8px 0 0">${entering
        ? '儲存後未回覆的 SKU 會轉為「已回覆」，回覆人記錄為「管理員代填（你的帳號）」，並寫入審計日誌。'
        : '管理員修改不佔用店舖的修改次數；店舖原本的回覆人及時間會保留，另記錄今次修改的管理員及時間。'}${matter.is_open ? '' : ' 此批次已封存，店舖不能修改，但管理員仍可更正紀錄。'}</p>
      <div id="dsku_admin_error" class="text-danger small"></div>
      <div class="d-flex gap-2 justify-content-end mt-3">
        <button class="btn btn-primary" data-save type="button">儲存</button>
        <button class="btn" data-cancel type="button">取消</button>
      </div></div>`;
    document.body.appendChild(overlay);
    applyModalFallback(overlay);
    lockBodyScroll();

    const wrap = overlay.querySelector('#dsku_admin_sections');
    (matter.items || []).forEach((item) => wrap.appendChild(buildAdminSkuSection(item)));
    updateAdminTotal();

    const errBox = overlay.querySelector('#dsku_admin_error');
    const saveBtn = overlay.querySelector('[data-save]');
    const cancelBtn = overlay.querySelector('[data-cancel]');

    const collect = () => {
      const shopLevel = matter.reply_scope === 'matter';
      return Array.from(wrap.querySelectorAll('[data-item]')).map((section) => {
        const item = matter.items.find((it) => it.id === section.dataset.item);
        const skuLabel = item ? item.sku : '—';
        const subject = shopLevel ? '本店回覆' : `SKU ${skuLabel}`;
        const fields = {};
        for (const field of (matter.reply_fields || [])) {
          const input = section.querySelector(`.dsku-cf-input[data-field="${field.key}"]`);
          const value = input ? String(input.value || '').trim() : '';
          if (!value) {
            if (field.required) {
              if (input) input.classList.add('is-invalid');
              throw new Error(`${subject}：「${field.label}」為必填`);
            }
            continue;
          }
          if (field.type === 'number' && !/^\d+(\.\d+)?$/.test(value)) {
            if (input) input.classList.add('is-invalid');
            throw new Error(`${subject}：「${field.label}」必須為數字`);
          }
          fields[field.key] = value;
        }
        const noteBox = section.querySelector('.dsku-sku-note');
        const note = noteBox ? noteBox.value.trim() : '';
        if (matter.reply_mode === 'custom') {
          if (!Object.keys(fields).length) throw new Error(`${subject}：請至少填寫一個回覆欄位`);
          return { item_id: section.dataset.item, lines: [], note, no_transfer: false, fields };
        }
        if (matter.reply_mode === 'safety') {
          if (!fields.f1) throw new Error(`${subject}：請選擇「同意」或「不同意」`);
          return { item_id: section.dataset.item, lines: [], note, no_transfer: false, fields };
        }
        const checkbox = section.querySelector('.dsku-no-transfer');
        if (checkbox && checkbox.checked) {
          return { item_id: section.dataset.item, lines: [], note, no_transfer: true, fields };
        }
        const lines = [];
        const seen = new Set();
        for (const row of sectionLines(section)) {
          const yearRaw = row.querySelector('.dsku-year').value.trim();
          const qtyRaw = row.querySelector('.dsku-qty').value.trim();
          if (!yearRaw && !qtyRaw) continue;
          if (!yearRaw) throw new Error(`SKU ${skuLabel}：請填寫貨品年期（MMYY）`);
          if (!qtyRaw) throw new Error(`SKU ${skuLabel}：年期「${yearRaw}」請填寫可調撥件數`);
          const year = normalizeYear(yearRaw);
          if (!year) throw new Error(`SKU ${skuLabel}：年期「${yearRaw}」格式不正確，請填 MMYY（例：0827）`);
          if (seen.has(year)) throw new Error(`SKU ${skuLabel}：年期 ${year} 重複，請合併為一行`);
          seen.add(year);
          const qty = Number(qtyRaw);
          if (!Number.isInteger(qty) || qty < 1) throw new Error(`SKU ${skuLabel}：年期 ${year} 的件數必須為 1 或以上的整數`);
          if (qty > 9999) throw new Error(`SKU ${skuLabel}：年期 ${year} 的件數不可超過 9999`);
          lines.push({ year_code: year, qty });
        }
        if (!lines.length) throw new Error(`SKU ${skuLabel}：請填寫至少一個年期，或選取「無可調撥件數」`);
        return { item_id: section.dataset.item, lines, note, no_transfer: false, fields };
      });
    };

    const close = () => {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      unlockBodyScroll();
      if (triggerBtn && document.contains(triggerBtn)) triggerBtn.focus();
    };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    cancelBtn.addEventListener('click', close);

    saveBtn.addEventListener('click', async () => {
      errBox.textContent = '';
      let items;
      try {
        items = collect();
        if (items.length !== (matter.items || []).length) throw new Error('請為事項內每個 SKU 填寫回覆');
      } catch (err) {
        errBox.textContent = err.message;
        return;
      }
      saveBtn.disabled = true;
      saveBtn.textContent = '儲存中…';
      const y = window.scrollY;
      try {
        const saved = await aFetch(`/api/admin/designated-sku/batches/${matter.batch_id}/matters/${matter.id}/reply`, {
          method: 'PUT',
          body: JSON.stringify({ items }),
        });
        close();
        await loadMatters();
        await loadBatches();
        await loadSummary();
        window.scrollTo(0, y);
        toast(saved?.entered ? `已代填回覆：${matter.matter_code}` : `已更新回覆：${matter.matter_code}`);
      } catch (err) {
        errBox.textContent = err.message;
        saveBtn.disabled = false;
        saveBtn.textContent = '儲存';
      }
    });
    document.addEventListener('keydown', onKey);
  }

  /* ---------------- 建立方式切換（Excel / 人手輸入） ---------------- */

  function setMode(mode) {
    document.querySelectorAll('[data-dsku-mode]').forEach((btn) => {
      const on = btn.dataset.dskuMode === mode;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll('[data-dsku-pane]').forEach((pane) => {
      pane.hidden = pane.dataset.dskuPane !== mode;
    });
    setBox('dsku_upload_result', '');
  }

  /** 後端回傳「YYYY-MM-DD HH:mm」（香港時間），轉成 datetime-local 需要的格式 */
  function toInputValue(value) {
    return value ? String(value).replace(' ', 'T').slice(0, 16) : '';
  }

  /** 截止時間一律對齊 15 分鐘（00／15／30／45）。
      input 本身已設 step="900"，瀏覽器只提供四個分鐘選項；
      這裡再接住手動輸入或舊資料，避免出現 18:07 這類分鐘。 */
  const DUE_STEP_MIN = 15;
  function snapDueInput(input) {
    if (!input || !input.value) return;
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(input.value);
    if (!m) return;
    const minutes = Number(m[5]);
    if (minutes % DUE_STEP_MIN === 0) return;
    // 用本地時間建 Date，向上取整到下一段（截止時間寧願遲少少，不可提早）；
    // 60 分會自動進位到下一個鐘／日
    const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), 0, 0, 0);
    if (Number.isNaN(dt.getTime())) return;
    dt.setMinutes(Math.ceil(minutes / DUE_STEP_MIN) * DUE_STEP_MIN);
    const pad = (n) => String(n).padStart(2, '0');
    input.value = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  }

  /* ---------------- 人手輸入 ---------------- */

  function addManualRow(row = {}) {
    const body = $('dsku_manual_body');
    if (!body) return;
    const tr = document.createElement('tr');
    tr.setAttribute('data-manual-row', '');
    tr.innerHTML = `
      <td><input class="form-control form-control-sm" data-f="site" maxlength="20" autocomplete="off" placeholder="HB20" value="${esc(row.site_code || '')}"></td>
      <td><input class="form-control form-control-sm" data-f="sku" maxlength="60" autocomplete="off" placeholder="107668017004" value="${esc(row.sku || '')}"></td>
      <td><input class="form-control form-control-sm" data-f="desc" maxlength="200" autocomplete="off" value="${esc(row.description || '')}"></td>
      <td><input class="form-control form-control-sm" data-f="stock" inputmode="numeric" autocomplete="off" placeholder="—" value="${row.stock_qty === null || row.stock_qty === undefined ? '' : esc(String(row.stock_qty))}"></td>
      <td><button class="btn btn-sm dsku-remove" type="button" aria-label="移除此行">✕</button></td>`;
    tr.querySelector('button').addEventListener('click', () => {
      if (body.querySelectorAll('[data-manual-row]').length <= 1) {
        tr.querySelectorAll('input').forEach((inp) => { inp.value = ''; });
      } else {
        tr.remove();
      }
    });
    body.appendChild(tr);
    return tr;
  }

  function collectManualRows() {
    return [...$('dsku_manual_body').querySelectorAll('[data-manual-row]')]
      .map((tr) => {
        const get = (f) => (tr.querySelector(`[data-f="${f}"]`)?.value || '').trim();
        return {
          site_code: get('site'),
          sku: get('sku'),
          description: get('desc'),
          stock_qty: get('stock'),
        };
      })
      .filter((r) => r.site_code || r.sku || r.stock_qty);
  }

  function applyPastedRows() {
    const box = $('dsku_manual_paste');
    const text = (box?.value || '').trim();
    if (!text) {
      toast('請先貼上資料', false);
      return;
    }
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let added = 0;
    for (const line of lines) {
      const sep = line.includes('\t') ? /\t/ : /,/;
      const parts = line.split(sep).map((p) => p.trim());
      if (!parts[0] && !parts[1]) continue;
      addManualRow({ site_code: parts[0], sku: parts[1], description: parts[2] || '', stock_qty: parts[3] || '' });
      added += 1;
    }
    box.value = '';
    $('dsku_manual_paste_box').hidden = true;
    toast(`已加入 ${added} 行，請核對後按「建立事項」`);
  }

  async function submitManual() {
    const res = $('dsku_upload_result');
    const subject = ($('dsku_subject').value || '').trim();
    const rows = collectManualRows();
    if (!subject) {
      res.innerHTML = alertHtml('danger', '請輸入事項主題');
      $('dsku_subject').focus();
      return;
    }
    if (!rows.length) {
      res.innerHTML = alertHtml('danger', '請至少輸入一行（Site Code 及 SKU）');
      return;
    }
    const btn = $('btn_dsku_manual_submit');
    btn.disabled = true;
    res.innerHTML = alertHtml('info', '建立事項中…');
    try {
      const data = await aFetch('/api/admin/designated-sku/batches/manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject,
          matter_type: matterTypeValue(),
          due_at: $('dsku_due_at').value || '',
          reference: ($('dsku_reference').value || '').trim(),
          instructions: ($('dsku_instructions').value || '').trim(),
          note: ($('dsku_note').value || '').trim(),
          rows,
          force: $('dsku_manual_force').checked ? '1' : '',
        }),
      });
      res.innerHTML = `
        <div class="alert alert-success">
          已建立批次 <b class="dsku-code">${esc(data.batchCode)}</b>：${data.matterCount} 個事項 / ${data.itemCount} 個 SKU（${data.storeCount} 間店舖）。
          <div class="small mt-1">同店多個 SKU 已歸入同一事項；店舖只會見到屬於自己 Site Code 的事項。</div>
        </div>`;
      $('dsku_manual_body').innerHTML = '';
      addManualRow();
      $('dsku_manual_force').checked = false;
      await loadBatches(true);
      await loadSummary();
      if (data.batchId) await openBatch(data.batchId, { silent: true });
    } catch (err) {
      if (err.status === 409 && err.data?.code === 'DUPLICATE_FILE') {
        res.innerHTML = alertHtml('warning', `${esc(err.message)}<div class="small mt-1">如確定要重新派發，請選取「相同清單已建立過仍要重新派發」再試。</div>`);
        $('dsku_manual_force').checked = true;
      } else {
        const list = (err.data?.errors || []).slice(0, 12)
          .map((e) => `<li>第 ${esc(String(e.row))} 行${e.siteCode ? `（${esc(e.siteCode)}）` : ''}：${esc(e.field)} — ${esc(e.reason)}</li>`)
          .join('');
        res.innerHTML = alertHtml('danger', `${esc(err.message)}${list ? `<ul class="mb-0 mt-1">${list}</ul>` : ''}`);
      }
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------------- SKU 補加／修改 ---------------- */

  let itemModalState = { mode: 'add', itemId: null, matterId: null };

  function openOverlay(id) {
    const el = $(id);
    if (!el) return;
    el.hidden = false;
    applyModalFallback(el);
    lockBodyScroll();
    el.dataset.open = '1';
  }

  function closeOverlay(id) {
    const el = $(id);
    if (!el) return;
    el.hidden = true;
    el.style.display = 'none';
    const errorBox = { dsku_item_overlay: 'dsku_item_error', dsku_batch_overlay: 'dsku_batch_modal_error', dsku_fields_overlay: 'dsku_fields_error' }[id];
    if (errorBox) setBox(errorBox, '');
    unlockBodyScroll();
  }

  function openItemModal(opts) {
    if (!currentBatch) return;
    const editing = opts.mode === 'edit';
    itemModalState = {
      mode: editing ? 'edit' : 'add',
      itemId: editing ? opts.item.id : null,
      matterId: editing ? opts.matter.id : null,
    };
    $('dsku_item_title').textContent = editing ? '修改 SKU' : '加入 SKU';
    $('dsku_item_hint').textContent = `${currentBatch.batch_code}｜${currentBatch.subject}`;
    $('dsku_item_site').value = editing ? opts.item.site_code : (opts.siteCode || '');
    $('dsku_item_sku').value = editing ? opts.item.sku : '';
    $('dsku_item_stock').value = editing && opts.item.stock_qty !== null ? String(opts.item.stock_qty) : '';
    $('dsku_item_desc').value = editing ? (opts.item.description || '') : '';
    setBox('dsku_item_error', '');
    openOverlay('dsku_item_overlay');
    ($('dsku_item_site').value ? $('dsku_item_sku') : $('dsku_item_site')).focus();
  }

  async function saveItemModal() {
    const site = ($('dsku_item_site').value || '').trim().toUpperCase();
    const sku = ($('dsku_item_sku').value || '').trim();
    if (!site) { setBox('dsku_item_error', '請填寫 Site Code'); return; }
    if (!sku) { setBox('dsku_item_error', '請填寫 SKU'); return; }
    const payload = {
      site_code: site,
      sku,
      description: ($('dsku_item_desc').value || '').trim(),
      stock_qty: ($('dsku_item_stock').value || '').trim(),
    };
    const btn = $('btn_dsku_item_save');
    btn.disabled = true;
    try {
      if (itemModalState.mode === 'add') {
        await aFetch(`/api/admin/designated-sku/batches/${currentBatch.id}/items`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        toast(`已加入 SKU ${sku}`);
      } else {
        await aFetch(`/api/admin/designated-sku/batches/${currentBatch.id}/items/${itemModalState.itemId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        toast(`已更新 SKU ${sku}`);
      }
      closeOverlay('dsku_item_overlay');
      await loadMatters();
      await loadBatches();
      await loadSummary();
    } catch (err) {
      setBox('dsku_item_error', esc(err.message));
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------------- 批次資料（截止時間） ---------------- */

  function openBatchModal() {
    if (!currentBatch) return;
    $('dsku_batch_hint').textContent = `${currentBatch.batch_code}｜${currentBatch.matter_count} 個事項 / ${currentBatch.row_count} 個 SKU`;
    $('dsku_batch_subject').value = currentBatch.subject || '';
    $('dsku_batch_due').value = toInputValue(currentBatch.due_at);
    $('dsku_batch_reference').value = currentBatch.reference || '';
    $('dsku_batch_instructions').value = currentBatch.instructions || '';
    $('dsku_batch_note').value = currentBatch.note || '';
    setBox('dsku_batch_modal_error', '');
    openOverlay('dsku_batch_overlay');
    $('dsku_batch_subject').focus();
  }

  async function saveBatchModal() {
    const subject = ($('dsku_batch_subject').value || '').trim();
    if (!subject) { setBox('dsku_batch_modal_error', '事項主題不可留空'); return; }
    const btn = $('btn_dsku_batch_save');
    btn.disabled = true;
    try {
      await aFetch(`/api/admin/designated-sku/batches/${currentBatch.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject,
          due_at: $('dsku_batch_due').value || '',
          reference: ($('dsku_batch_reference').value || '').trim(),
          instructions: $('dsku_batch_instructions').value || '',
          note: ($('dsku_batch_note').value || '').trim(),
        }),
      });
      toast('已更新批次資料');
      closeOverlay('dsku_batch_overlay');
      await loadBatches();
      await loadSummary();
      if (currentBatch) await openBatch(currentBatch.id, { silent: true });
    } catch (err) {
      setBox('dsku_batch_modal_error', esc(err.message));
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------------- 回覆欄位（每批次不同，最多 10 個） ---------------- */

  let fieldDraft = [];

  function nextFieldKey() {
    const used = new Set(fieldDraft.map((f) => f.key));
    let n = 1;
    while (used.has(`f${n}`)) n += 1;
    return `f${n}`;
  }

  function renderFieldDraft() {
    const body = $('dsku_fields_body');
    body.innerHTML = fieldDraft.length
      ? fieldDraft.map((f, i) => `
        <tr data-i="${i}">
          <td><input class="form-control form-control-sm dsku-fd-label" maxlength="80" value="${esc(f.label)}" aria-label="第 ${i + 1} 個欄位名稱" placeholder="例：有多少行陳列"></td>
          <td><select class="form-select form-select-sm dsku-fd-type" aria-label="第 ${i + 1} 個欄位類型">
            <option value="text"${f.type === 'text' ? ' selected' : ''}>文字</option>
            <option value="number"${f.type === 'number' ? ' selected' : ''}>數字</option>
            <option value="choice"${f.type === 'choice' ? ' selected' : ''}>單選</option>
          </select></td>
          <td class="text-center"><input type="checkbox" class="form-check-input dsku-fd-required"${f.required ? ' checked' : ''} aria-label="第 ${i + 1} 個欄位必填"></td>
          <td><button class="btn btn-sm btn-outline-danger" type="button" data-fd-del="${i}">移除</button></td>
        </tr>`).join('')
      : '<tr><td colspan="4" class="text-secondary small">沒有自定欄位（此批次只要求年期／可調撥件數）。</td></tr>';
    $('dsku_fields_count').textContent = `${fieldDraft.length} / 10 個欄位`;
    $('btn_dsku_fields_add').disabled = fieldDraft.length >= 10;
  }

  function openFieldsModal() {
    if (!currentBatch) return;
    if (currentBatch.reply_mode === 'safety') {
      toast('Safety 調整批次的回覆欄位固定（回覆／原因／新 Safety），不可修改');
      return;
    }
    fieldDraft = (currentBatch.reply_fields || []).map((f) => ({ ...f }));
    $('dsku_fields_hint').textContent =
      `${currentBatch.batch_code}｜${currentBatch.reply_scope === 'matter' ? '全店回覆一次' : '逐個 SKU 回覆'}`;
    $('dsku_fields_mode').value = currentBatch.reply_mode || 'stock_year';
    setBox('dsku_fields_error', '');
    renderFieldDraft();
    openOverlay('dsku_fields_overlay');
  }

  async function saveFieldsModal() {
    if (!currentBatch) return;
    const mode = $('dsku_fields_mode').value;
    const fields = fieldDraft
      .map((f) => {
        const out = { key: f.key, label: String(f.label || '').trim(), type: f.type || 'text', required: !!f.required };
        if (Array.isArray(f.options) && f.options.length) out.options = f.options;
        if (typeof f.hint === 'string' && f.hint.trim()) out.hint = f.hint.trim();
        return out;
      })
      .filter((f) => f.label);
    if (mode !== 'stock_year' && !fields.length) {
      setBox('dsku_fields_error', '回覆內容包含自定欄位時，請至少設定一個欄位');
      return;
    }
    const btn = $('btn_dsku_fields_save');
    btn.disabled = true;
    try {
      await aFetch(`/api/admin/designated-sku/batches/${currentBatch.id}/reply-fields`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields, reply_mode: mode }),
      });
      toast('已更新回覆欄位');
      closeOverlay('dsku_fields_overlay');
      await loadBatches();
      if (currentBatch) await openBatch(currentBatch.id, { silent: true });
    } catch (err) {
      setBox('dsku_fields_error', esc(err.message));
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------------- 上載 ---------------- */

  async function uploadBatch() {
    const res = $('dsku_upload_result');
    const subject = ($('dsku_subject').value || '').trim();
    const file = $('dsku_file').files[0];
    if (!subject) {
      res.innerHTML = alertHtml('danger', '請輸入事項主題');
      $('dsku_subject').focus();
      return;
    }
    if (!file) {
      res.innerHTML = alertHtml('danger', '請選擇 .xlsx 檔案');
      return;
    }
    const fd = new FormData();
    fd.append('subject', subject);
    fd.append('matter_type', matterTypeValue());
    fd.append('due_at', $('dsku_due_at').value || '');
    fd.append('reference', ($('dsku_reference').value || '').trim());
    fd.append('instructions', ($('dsku_instructions').value || '').trim());
    fd.append('note', ($('dsku_note').value || '').trim());
    const replyMode = $('dsku_reply_mode');
    if (replyMode) fd.append('reply_mode', replyMode.value || 'auto');
    if ($('dsku_force').checked) fd.append('force', '1');
    fd.append('file', file);

    const btn = $('btn_dsku_upload');
    btn.disabled = true;
    res.innerHTML = alertHtml('info', '上載及建立事項中…');
    try {
      const data = await aFetch('/api/admin/designated-sku/batches', { method: 'POST', body: fd });
      const warnRows = (data.warnings || []).slice(0, 8).map((w) =>
        `<li>第 ${esc(String(w.row))} 行${w.siteCode ? `（${esc(w.siteCode)}）` : ''}：${esc(w.reason)}</li>`).join('');
      const replyInfo = data.replyMode === 'safety'
        ? '｜<b>Safety 調整</b>（逐個 SKU 回覆同意／不同意）'
        : (data.replyFields || []).length
          ? `｜回覆欄位 <b>${data.replyFields.length}</b> 個（${data.replyScope === 'matter' ? '全店回覆一次' : '逐個 SKU 回覆'}）`
          : '｜只有年期／可調撥件數';
      res.innerHTML = `
        <div class="alert alert-success">
          已建立批次 <b class="dsku-code">${esc(data.batchCode)}</b>：${data.matterCount} 個事項 / ${data.itemCount} 個 SKU（${data.storeCount} 間店舖）${replyInfo}。
          ${data.skippedRows ? `已剔除 ${data.skippedRows} 個合計／空白列。` : ''}
          <div class="small mt-1">同店多個 SKU 已歸入同一事項；店舖只會見到屬於自己 Site Code 的事項。可按「批次列表 → 明細」複製直 link${data.replyMode === 'safety' ? '' : ((data.replyFields || []).length ? '，或按「回覆欄位」改名／設必填' : '')}。</div>
        </div>
        ${warnRows ? `<div class="alert alert-warning"><b>${data.warnings.length} 個匯入提示</b>（事項已建立，請核對）<ul class="mb-0">${warnRows}</ul></div>` : ''}`;
      $('dsku_force').checked = false;
      $('dsku_file').value = '';
      await loadBatches(true);
      await loadSummary();
      if (data.batchId) await openBatch(data.batchId, { silent: true });
    } catch (err) {
      if (err.status === 409 && err.data?.code === 'DUPLICATE_FILE') {
        res.innerHTML = alertHtml('warning', `${esc(err.message)}<div class="small mt-1">如確定要重新派發，請選取「仍要重新上載」再試。</div>`);
        $('dsku_force').checked = true;
      } else {
        const list = (err.data?.errors || []).slice(0, 12)
          .map((e) => `<li>第 ${esc(String(e.row))} 行${e.siteCode ? `（${esc(e.siteCode)}）` : ''}：${esc(e.field)} — ${esc(e.reason)}</li>`)
          .join('');
        const warn = (err.data?.warnings || []).slice(0, 6)
          .map((w) => `<li>第 ${esc(String(w.row))} 行${w.siteCode ? `（${esc(w.siteCode)}）` : ''}：${esc(w.reason)}</li>`)
          .join('');
        res.innerHTML = alertHtml('danger', `${esc(err.message)}${list ? `<ul class="mb-0 mt-1">${list}</ul>` : ''}${warn ? `<div class="small mt-1">其他提示：</div><ul class="mb-0">${warn}</ul>` : ''}`);
      }
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------------- 匯出 ---------------- */

  async function exportExcel(statusOverride) {
    const params = new URLSearchParams();
    const batch = $('dsku_exp_batch').value;
    const site = ($('dsku_exp_site').value || '').trim();
    const status = statusOverride ?? $('dsku_exp_status').value;
    if (batch) params.set('batch_id', batch);
    if (site) params.set('site_code', site);
    if (status) params.set('status', status);
    const box = $('dsku_export_result');
    box.innerHTML = alertHtml('info', '匯出中…');
    try {
      const blob = await gFetch(`/api/admin/designated-sku/export?${params.toString()}`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      a.href = url;
      a.download = `Designated_SKU_${stamp}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
      box.innerHTML = alertHtml('success', '已匯出 Excel（事項回覆 / 年期明細 / 未回覆事項）。');
    } catch (err) {
      box.innerHTML = alertHtml('danger', esc(err.message));
    }
  }

  /* ---------------- 初始化 ---------------- */

  function init() {
    if (!$('panel-designated-sku')) return;
    AdminPager.bindSize($('dsku_page_size'), PAGE_SIZE_KEY, () => loadBatches(true));
    // 截止時間只接受 00／15／30／45（建立事項 + 編輯批次兩個入口）
    ['dsku_due_at', 'dsku_batch_due'].forEach((id) => {
      const input = $(id);
      if (!input) return;
      input.addEventListener('change', () => snapDueInput(input));
      input.addEventListener('blur', () => snapDueInput(input));
    });
    $('btn_dsku_upload').addEventListener('click', uploadBatch);
    $('btn_dsku_refresh').addEventListener('click', async () => { await loadBatches(); await loadSummary(); });
    $('btn_dsku_detail_close').addEventListener('click', closeDetail);
    $('btn_dsku_apply_filter').addEventListener('click', () => loadMatters());
    $('dsku_filter_site').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadMatters(); });
    $('btn_dsku_copy_all').addEventListener('click', async () => {
      const pending = currentMatters.filter((m) => m.status === 'pending' && m.is_open);
      if (!pending.length) { toast('此批次已沒有未回覆事項', false); return; }
      const text = pending.map((m) => `${m.site_code}\t${m.matter_code}\t${matterLink(m.matter_code)}`).join('\n');
      const ok = await copyText(text);
      toast(ok ? `已複製 ${pending.length} 條未回覆直 link（Site / 事項編號 / 網址）` : '複製失敗', ok);
    });
    // 建立方式切換
    document.querySelectorAll('[data-dsku-mode]').forEach((btn) => {
      btn.addEventListener('click', () => setMode(btn.dataset.dskuMode));
    });
    // 人手輸入
    $('btn_dsku_manual_add').addEventListener('click', () => addManualRow());
    $('btn_dsku_manual_paste_toggle').addEventListener('click', () => {
      const box = $('dsku_manual_paste_box');
      box.hidden = !box.hidden;
      if (!box.hidden) $('dsku_manual_paste').focus();
    });
    $('btn_dsku_manual_paste_apply').addEventListener('click', applyPastedRows);
    $('btn_dsku_manual_paste_clear').addEventListener('click', () => { $('dsku_manual_paste').value = ''; });
    $('btn_dsku_manual_submit').addEventListener('click', submitManual);
    // SKU 補加／修改
    $('btn_dsku_add_item').addEventListener('click', () => {
      const site = ($('dsku_filter_site').value || '').trim().toUpperCase();
      openItemModal({ mode: 'add', siteCode: site });
    });
    $('btn_dsku_item_save').addEventListener('click', saveItemModal);
    $('btn_dsku_item_cancel').addEventListener('click', () => closeOverlay('dsku_item_overlay'));
    // 批次資料（截止時間）
    $('btn_dsku_edit_batch').addEventListener('click', openBatchModal);
    $('btn_dsku_batch_save').addEventListener('click', saveBatchModal);
    $('btn_dsku_batch_cancel').addEventListener('click', () => closeOverlay('dsku_batch_overlay'));
    // 回覆欄位
    $('btn_dsku_edit_fields').addEventListener('click', openFieldsModal);
    $('btn_dsku_fields_add').addEventListener('click', () => {
      if (fieldDraft.length >= 10) return;
      fieldDraft.push({ key: nextFieldKey(), label: '', type: 'text', required: false });
      renderFieldDraft();
      const inputs = document.querySelectorAll('#dsku_fields_body .dsku-fd-label');
      const last = inputs[inputs.length - 1];
      if (last) last.focus();
    });
    $('dsku_fields_body').addEventListener('input', (e) => {
      const row = e.target.closest('tr');
      if (!row || !row.dataset.i) return;
      const i = Number(row.dataset.i);
      if (fieldDraft[i] && e.target.classList.contains('dsku-fd-label')) fieldDraft[i].label = e.target.value;
    });
    $('dsku_fields_body').addEventListener('change', (e) => {
      const row = e.target.closest('tr');
      if (!row || !row.dataset.i) return;
      const i = Number(row.dataset.i);
      if (!fieldDraft[i]) return;
      if (e.target.classList.contains('dsku-fd-type')) fieldDraft[i].type = e.target.value;
      if (e.target.classList.contains('dsku-fd-required')) fieldDraft[i].required = e.target.checked;
    });
    $('dsku_fields_body').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-fd-del]');
      if (!btn) return;
      fieldDraft.splice(Number(btn.dataset.fdDel), 1);
      renderFieldDraft();
    });
    $('btn_dsku_fields_save').addEventListener('click', saveFieldsModal);
    $('btn_dsku_fields_cancel').addEventListener('click', () => closeOverlay('dsku_fields_overlay'));
    [['dsku_item_overlay', 'dsku_item'], ['dsku_batch_overlay', 'dsku_batch'], ['dsku_fields_overlay', 'dsku_fields']].forEach(([overlayId]) => {
      $(overlayId).addEventListener('click', (e) => {
        if (e.target === e.currentTarget) closeOverlay(overlayId);
      });
    });
    $('btn_dsku_export').addEventListener('click', () => exportExcel());
    $('btn_dsku_export_pending').addEventListener('click', () => exportExcel('pending'));

    if ($('dsku_manual_body') && !$('dsku_manual_body').querySelector('[data-manual-row]')) addManualRow();

    // 由 admin.js 在切換到此 tab 時呼叫；第一次才真正載入
    globalThis.__dskuRefresh = async () => {
      await loadBatches();
      await loadSummary();
    };
    // 總覽（首頁）的「事項總覽」卡：切換到總覽或「立即更新」時同步刷新
    globalThis.__dskuSummaryRefresh = loadSummary;
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
