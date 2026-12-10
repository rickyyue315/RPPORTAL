/* Admin 存貨 Dashboard（獨立於 admin.js / admin-zero-sales.js：自有 CSRF / fetch / esc，
   所有 DOM id 以 stk_ 為前綴，不與現有頁面任何 id 或狀態衝突） */
(() => {
  const $ = (id) => document.getElementById(id);

  /* report_kind 的權威值（migration 的 CHECK）：weekly / month_end / ad_hoc，不要用別名 */
  const KIND_LABELS = { weekly: '週更', month_end: '月結', ad_hoc: '臨時' };
  /* data_category 的權威值（migration 044 CHECK）：p90d_0sales / d_item */
  const CATEGORY_LABELS = { p90d_0sales: '90日0銷售', d_item: 'D item Value' };
  const BATCH_PAGE_KEY = 'ndrf_admin_stock_batch_page_size';
  const WEEK_PAGE_KEY = 'ndrf_admin_stock_week_page_size';
  /** 佔比趨勢「放大波動」（Y 軸非 0 起點）的使用者偏好 */
  const TREND_ZOOM_KEY = 'ndrf_admin_stock_trend_zoom_y';
  const COLOR_MAIN = '#0f5c9c';
  const COLOR_REF = '#94a3b8';
  /** 12 個月之前（去年）的線：淺灰藍，和主線、虛線參考線都分得開 */
  const COLOR_BEFORE = '#b9c6d4';
  const COLOR_RF = '#0f766e';
  const COLOR_RF_BEFORE = '#99c7c2';
  const COLOR_D_ITEM = '#d97706';
  const COLOR_D_ITEM_BEFORE = '#f3c68f';
  /** 不良÷SKU Carry Top 15 的紅色門檻（全公司加權約 11–12%，≥20% 視為明顯偏高） */
  const OVS_CARRY_RATIO_ALERT = 0.2;

  let csrf = null;
  let started = false;
  let summaryCache = null;
  let batchPage = 1;
  let selectedWeek = '';
  let weekRows = [];
  let weekTotals = null;
  /** 新店觀察期（日），由 API 回傳，避免前後端各寫一個數字 */
  let weekGraceDays = 90;
  /** 趨勢圖顯示期間（月）：3 / 6 / 12 / 24，預設 12；資料永久保留，只影響畫幾多 */
  let chartMonths = 12;
  /** 佔比趨勢卡的自選店舖：空字串 = 全公司；__same_store__ = Apple to Apple 同店可比；其餘 = 單店 site_code */
  const SAME_STORE_VALUE = '__same_store__';
  let chartStoreSite = '';
  /** 佔比趨勢圖指標：ratio = 不良存貨佔比；ovs_carry = 不良 SKU ÷ Carry；d_item = D item 佔比；rf_count = RF SKU 數 */
  let trendMetric = 'ratio';
  /** 趨勢圖顯示單位：pct = 佔比 %；val = 實際數值（金額 / SKU 數） */
  let trendUnit = 'pct';
  /**
   * 佔比趨勢「放大波動」：預設開，Y 軸下限貼近數據最低點（非 0 起點），
   * 令 8%–11% 這種窄幅上落在圖上睇得出大起大跌。圖表會標明「Y 軸由 x 起」，不會靜靜誤導。
   */
  let trendZoomY = true;
  let chartStoreView = null;
  let chartStoreRequestSeq = 0;
  let chartStoreOptionsLoaded = false;
  /** S27 風格診斷圖狀態：氣泡圖顯示模式（om/top_best/all）、OM 篩選、健康結構維度（om/nature/store）與模式（amount/pct） */
  let diagBubbleMode = 'om';
  let diagBubbleOm = '';
  let diagHealthDim = 'om';
  let diagHealthMode = 'amount';
  /** MTD 排名／店舖佔比口徑：sku = 不良 SKU ÷ SKU Carry；value = 不良存貨值 ÷ 店舖存貨值 */
  let groupMetric = 'sku';
  /** 當月（MTD）每店排名：另外快取該期明細，避免使用者切換舊批次時排名跟著跳 */
  let mtdWeekDate = '';
  let mtdWeekRows = [];
  let mtdPeriodInfo = null;
  /** MTD 顯示方式：rank = 排行榜（Top 15 表格）；share = 店舖佔比（按 Shop Nature 分組的柱狀排名） */
  let mtdView = 'share';
  /** 店舖佔比只顯示邊個分區：all = 全部（預設）／local／mix／tourist；不寫 localStorage，每次載入都回到全部 */
  let shareNature = 'all';
  /** 店舖佔比 OM 篩選（空 = 全部 OM）；同樣不寫 localStorage，選項由該期資料自動產生 */
  let shareOm = '';
  /** 排行榜篩選：OM 名（空 = 全部）／Shop Nature key（空 = 全部）；同樣不寫 localStorage */
  let rankOm = '';
  let rankNature = '';
  let weekPage = 1;
  let autoDate = '';

  /* ==================== 網絡 ==================== */

  async function getCsrf(force) {
    if (!csrf || force) {
      const res = await fetch('/api/csrf', { credentials: 'same-origin', cache: 'no-store' });
      const data = await res.json().catch(() => null);
      csrf = (data && data.token) || csrf;
    }
    return csrf;
  }

  /**
   * 帶 CSRF 的請求；失敗時拋出 Error（附 status / data，方便分辨 409 DATE_CONFLICT）。
   *
   * 寫入類請求一律重新取 token：cookie 只有 24 小時，而這個 tab 可能開著過夜，
   * 記憶體裡的舊 token 與 cookie 一不一致，所有寫入都會 403。
   * 若仍然收到 CSRF 403（例如另一個分頁剛換了 cookie），換 token 重試一次。
   */
  async function aFetch(url, opts = {}) {
    const method = String(opts.method || 'GET').toUpperCase();
    const isWrite = method !== 'GET' && method !== 'HEAD';
    let res = null;
    let data = null;
    let csrfFailed = false;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await getCsrf(attempt > 0 || isWrite);
      const headers = { ...(opts.headers || {}) };
      if (token) headers['x-csrf-token'] = token;
      if (opts.body && !(opts.body instanceof FormData)) headers['Content-Type'] = 'application/json';
      res = await fetch(url, { ...opts, headers, credentials: 'same-origin' });
      data = await res.json().catch(() => null);
      csrfFailed = res.status === 403 && /csrf/i.test(String((data && data.error) || ''));
      // FormData 可重複送出，所以重試安全
      if (!csrfFailed || attempt > 0) break;
    }

    if (!res || !res.ok) {
      const message = csrfFailed
        ? '安全憑證已過期，請重新整理頁面（F5）再試'
        : (data && data.error) || `請求失敗 (${res ? res.status : 0})`;
      const err = new Error(message);
      err.status = res ? res.status : 0;
      err.data = data;
      throw err;
    }
    return data;
  }

  /* ==================== 小工具 ==================== */

  function esc(value) {
    const div = document.createElement('div');
    div.textContent = value == null ? '' : value;
    return div.innerHTML;
  }

  /** 屬性值用：esc() 不處理引號，插入 value="…" 時要額外跳脫，避免備註含 " 破壞屬性。 */
  function escAttr(value) {
    return esc(value).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /** PG numeric 會以字串回傳，一律經此轉換；缺失／非數字回 null（不是 0）。 */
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

  function fmtInt(value) {
    const n = num(value);
    if (n === null) return '—';
    return Math.round(n).toLocaleString('en-US');
  }

  /** SKU 絕對增減用正負號；不套紅綠色，因 RF 增加或減少本身沒有好壞結論。 */
  function fmtSignedInt(value) {
    const n = num(value);
    if (n === null) return '—';
    const rounded = Math.round(n);
    return `${rounded > 0 ? '+' : ''}${rounded.toLocaleString('en-US')}`;
  }

  function fmtMoney(value) {
    const n = num(value);
    if (n === null) return '—';
    return `$${fmtInt(n)}`;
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
    if (n === null) return 'text-secondary';
    if (n > 0.0001) return 'text-danger';
    if (n < -0.0001) return 'text-success';
    return 'text-secondary';
  }

  function wowArrow(value) {
    const n = num(value);
    if (n === null) return '';
    if (n > 0.0001) return '▲ ';
    if (n < -0.0001) return '▼ ';
    return '＝ ';
  }

  /**
   * KPI 副標用的「較上期」增減文字（HTML）：紅＝上升（轉差）、綠＝下降（改善）。
   * 顏色只落在這段文字，數值本身不上色，免得把升跌誤讀成「這個水平好壞」。
   */
  function deltaNote(value, label) {
    const n = num(value);
    if (n === null) return `${esc(label)} <span class="text-secondary">暫無對比</span>`;
    return `${esc(label)} <span class="${wowClass(n)}">${wowArrow(n)}${fmtPt(n)}</span>`;
  }

  function kindLabel(kind) {
    return KIND_LABELS[kind] || kind || '—';
  }

  function categoryLabel(category) {
    return CATEGORY_LABELS[category] || CATEGORY_LABELS.p90d_0sales;
  }

  function categoryBadge(category) {
    const isDItem = category === 'd_item';
    const cls = isDItem ? 'badge bg-amber-lt text-amber' : 'badge bg-blue-lt text-blue';
    return `<span class="${cls}">${esc(categoryLabel(category))}</span>`;
  }

  function shortShop(name) {
    const s = String(name || '');
    return s.length > 16 ? `${s.slice(0, 16)}…` : s;
  }

  /**
   * 報表的 Shop 欄多數寫成「HB41 - 九龍城」，Site 欄已經有店號，
   * 這裡把開頭的店號與分隔符去掉，避免同一行出現兩次 Site Code。
   * 去掉後為空（Shop 欄只有店號）就保留原文。
   */
  function shopLabel(row) {
    const code = String((row && row.site_code) || '').trim();
    const name = String((row && row.shop) || '').trim();
    if (!code || !name) return name;
    const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // 店號後面必須接分隔符或行尾，避免 HC6 誤截 HC63 這類前綴相同的店號
    const stripped = name.replace(new RegExp(`^${escaped}(?=[\\s\\-–—:：|/]|$)[\\s\\-–—:：|/]*`, 'i'), '').trim();
    return stripped || name;
  }

  /** 店舖性質（報表 Shop Nature：Local / Non Tourist / Tourist / Mix）＋ 中文提示 */
  const NATURE_LABELS = { local: '民生區（Local / Non Tourist）', tourist: '遊客區', mix: '混合區' };
  function natureTitle(value) {
    const key = String(value || '').trim().toLowerCase();
    return NATURE_LABELS[key] ? `Shop Nature：${value}（${NATURE_LABELS[key]}）` : 'Shop Nature（報表原值）';
  }

  /** 'YYYY-MM-DD' 往前推 n 個月；月底自動夾到該月最後一日（例：3-31 減 1 月 → 2-28） */
  function monthsBefore(dateStr, n) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ''));
    if (!m) return '';
    const year = Number(m[1]);
    const month = Number(m[2]) - 1 - n;
    const day = Number(m[3]);
    const target = new Date(Date.UTC(year, month, 1));
    const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
    target.setUTCDate(Math.min(day, lastDay));
    const mm = String(target.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(target.getUTCDate()).padStart(2, '0');
    return `${target.getUTCFullYear()}-${mm}-${dd}`;
  }

  /** 香港時區的目前月份 'YYYY-MM'（後台使用者多數在 HK；失敗時回落 UTC） */
  function hkMonthNow() {
    try {
      const parts = new Intl.DateTimeFormat('en', {
        timeZone: 'Asia/Hong_Kong',
        year: 'numeric',
        month: '2-digit',
      }).formatToParts(new Date());
      const year = parts.find((part) => part.type === 'year')?.value;
      const month = parts.find((part) => part.type === 'month')?.value;
      if (year && month) return `${year}-${month}`;
    } catch {
      /* 舊瀏覽器沒有 formatToParts，下面用 UTC 月份 */
    }
    return new Date().toISOString().slice(0, 7);
  }

  /**
   * MTD 期別：優先用「香港目前月份」內最新一期；本月未上載時回落最新資料月份，
   * 並由 UI 標明是「最新月份」而非當月。
   */
  function mtdPeriodOf(series) {
    const dates = [...new Set((Array.isArray(series) ? series : [])
      .map((row) => String((row && row.report_date) || '').slice(0, 10))
      .filter(Boolean))].sort();
    if (!dates.length) return null;
    const currentMonth = hkMonthNow();
    const inMonth = dates.filter((date) => date.slice(0, 7) === currentMonth);
    const date = inMonth.length ? inMonth[inMonth.length - 1] : dates[dates.length - 1];
    return {
      date,
      month: date.slice(0, 7),
      is_current_month: date.slice(0, 7) === currentMonth,
    };
  }

  /** 不參與排名的標記：新店（觀察期內）／上期無數據 */
  function newTag(row) {
    if (!row || !row.is_new) return '';
    if (row.new_reason === 'new_store') {
      const since = row.first_seen ? `，系統首次見到 ${row.first_seen}` : '';
      const tip = `報表 Shop Type = NEW STORE，仍在 ${weekGraceDays} 天新店觀察期內${since}`;
      return `<span class="text-secondary small" title="${escAttr(tip)}">（新店）</span>`;
    }
    return '<span class="text-secondary small">（上期無數據）</span>';
  }

  function setResult(id, type, message) {
    const el = $(id);
    if (!el) return;
    if (!message) { el.innerHTML = ''; return; }
    el.innerHTML = `<div class="alert ${alertClass(type)}">${esc(message)}</div>`;
  }

  function setResultHtml(id, type, html) {
    const el = $(id);
    if (!el) return;
    if (!html) { el.innerHTML = ''; return; }
    el.innerHTML = `<div class="alert ${alertClass(type)}">${html}</div>`;
  }

  function alertClass(type) {
    if (type === 'error') return 'alert-danger';
    if (type === 'success') return 'alert-success';
    if (type === 'warning') return 'alert-warning';
    return 'alert-info';
  }

  /* ==================== 彈出視窗（自行管理，不碰現有 #export_confirm_overlay） ==================== */

  function applyModalFallback(overlay, maxWidth) {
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
      box.style.maxWidth = maxWidth || '460px';
      box.style.width = '100%';
      box.style.boxShadow = '0 10px 30px rgba(0,0,0,.25)';
      box.style.maxHeight = 'calc(100vh - 48px)';
      box.style.overflowY = 'auto';
      box.style.boxSizing = 'border-box';
    }
  }

  /**
   * 通用彈出視窗。onOk 回傳 false 表示「留在彈出視窗」（例如日期衝突），其餘值代表完成。
   * 沒有 onOk = 純確認（true / null）。
   */
  function openDialog({ title, bodyHtml, okLabel = '確認', cancelLabel = '取消', danger = false, maxWidth, onMount, onOk }) {
    return new Promise((resolve) => {
      let settled = false;
      const overlay = document.createElement('div');
      overlay.className = 'stk-overlay';
      overlay.innerHTML = `<div class="modal-box" role="dialog" aria-modal="true" aria-label="${escAttr(title)}">
        <h3 class="${danger ? 'text-danger' : ''}">${esc(title)}</h3>
        <div class="stk-dialog-body">${bodyHtml || ''}</div>
        <div id="stk_dialog_error" class="text-danger small mt-2"></div>
        <div class="d-flex gap-2 justify-content-end mt-4">
          <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" type="button" data-ok>${esc(okLabel)}</button>
          <button class="btn" type="button" data-cancel>${esc(cancelLabel)}</button>
        </div></div>`;
      document.body.appendChild(overlay);
      applyModalFallback(overlay, maxWidth);
      document.body.classList.add('stk-modal-open');
      if (typeof onMount === 'function') onMount(overlay);

      const okBtn = overlay.querySelector('[data-ok]');
      const cancelBtn = overlay.querySelector('[data-cancel]');
      const errBox = overlay.querySelector('#stk_dialog_error');
      const focusEl = overlay.querySelector('input, select, textarea') || cancelBtn;

      const close = (value) => {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKey);
        overlay.remove();
        if (!document.querySelector('.stk-overlay')) document.body.classList.remove('stk-modal-open');
        resolve(value);
      };
      const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(null); } };
      cancelBtn.addEventListener('click', () => close(null));
      overlay.addEventListener('click', (e) => { if (e.target === overlay) close(null); });
      document.addEventListener('keydown', onKey);
      okBtn.addEventListener('click', async () => {
        errBox.textContent = '';
        if (!onOk) { close(true); return; }
        const original = okBtn.textContent;
        okBtn.disabled = true;
        okBtn.textContent = '處理中…';
        try {
          if (typeof onOk === 'function') {
            const value = await onOk(overlay, (msg) => { errBox.textContent = msg; });
            if (value === false) return;
            close(value === undefined ? true : value);
            return;
          }
          close(true);
        } catch (err) {
          errBox.textContent = (err && err.message) || '操作失敗';
        } finally {
          okBtn.disabled = false;
          okBtn.textContent = original;
        }
      });
      focusEl.focus();
    });
  }

  function confirmStk(title, lines, okLabel, danger = true) {
    const body = (lines || []).map((line) => `<p class="text-secondary small" style="margin:6px 0">${esc(line)}</p>`).join('');
    return openDialog({ title, bodyHtml: body, okLabel: okLabel || '確認', danger });
  }

  /* ==================== 檔名日期偵測（pre-fill 報表日期，可手改） ==================== */

  const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

  function isoOf(year, month, day) {
    const d = new Date(Date.UTC(year, month - 1, day));
    if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return '';
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    return `${year}-${mm}-${dd}`;
  }

  /** '23Oct2026' / '23-Oct-2026' / '2026-10-23' / '23102026' / 'By Shop_25Oct2026.xlsx' → 'YYYY-MM-DD' */
  function dateFromFileName(name) {
    const s = String(name || '');
    if (!s) return '';
    let m = /(\d{1,2})[\s_-]?([A-Za-z]{3})[A-Za-z]*[\s_-]?(\d{4})/.exec(s);
    if (m) {
      const day = Number(m[1]);
      const month = MONTHS[m[2].toLowerCase()];
      const year = Number(m[3]);
      if (month) {
        const iso = isoOf(year, month, day);
        if (iso) return iso;
      }
    }
    m = /(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (m) {
      const iso = isoOf(Number(m[1]), Number(m[2]), Number(m[3]));
      if (iso) return iso;
    }
    m = /(?:^|\D)(\d{2})(\d{2})(\d{4})(?:\D|$)/.exec(s);
    if (m) {
      const iso = isoOf(Number(m[3]), Number(m[2]), Number(m[1]));
      if (iso) return iso;
    }
    return '';
  }

  function setDateHint(html) {
    const el = $('stk_date_hint');
    if (el) el.innerHTML = html;
  }

  function syncDateHint() {
    const dateEl = $('stk_date');
    const value = dateEl ? dateEl.value : '';
    if (!value) {
      setDateHint('檔名含 <code>23Oct2026</code> 這類日期會自動填入報表日期（可再手改）');
      return;
    }
    const kind = $('stk_kind') ? $('stk_kind').value : 'weekly';
    setDateHint(`報表日期：<b>${esc(value)}</b>｜類型：<b>${esc(kindLabel(kind))}</b>。同一日期再上載會直接取代舊批次。`);
  }

  /* ==================== 上載 ==================== */

  async function upload() {
    const fileEl = $('stk_file');
    const dateEl = $('stk_date');
    const catEl = $('stk_category');
    const kindEl = $('stk_kind');
    const noteEl = $('stk_note');
    const btn = $('btn_stk_upload');
    const file = fileEl && fileEl.files && fileEl.files[0];
    const reportDate = (dateEl && dateEl.value ? dateEl.value : '').trim();
    const dataCategory = (catEl && catEl.value) || 'p90d_0sales';

    if (!file) { setResult('stk_upload_result', 'error', '請選擇 Excel 檔案（.xlsx）。'); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) { setResult('stk_upload_result', 'error', '請先選擇報表日期（檔名有日期會自動填入，可手改）。'); return; }

    const form = new FormData();
    form.append('file', file);
    form.append('report_date', reportDate);
    form.append('data_category', dataCategory);
    form.append('report_kind', (kindEl && kindEl.value) || 'weekly');
    form.append('note', (noteEl && noteEl.value ? noteEl.value : '').trim());

    if (btn) { btn.disabled = true; btn.textContent = '上載中…'; }
    setResultHtml('stk_upload_result', 'info', '上載及解析中，請稍候…');
    try {
      const data = (await aFetch('/api/admin/stock/batches', { method: 'POST', body: form })) || {};
      renderUploadResult(data, reportDate);
      if (fileEl) fileEl.value = '';
      if (noteEl) noteEl.value = '';
      selectedWeek = reportDate;
      weekPage = 1;
      batchPage = 1;
      await refreshAll();
    } catch (err) {
      renderUploadError(err, file && file.name);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '上載並取代同日同類別批次'; }
    }
  }

  function renderUploadError(err, fileName) {
    const data = (err && err.data) || {};
    const errors = Array.isArray(data.errors) ? data.errors : [];
    const warnings = Array.isArray(data.warnings) ? data.warnings : [];
    const isBySku = /by[\s_-]*sku/i.test(String(fileName || ''));

    const lines = [`<div><b>${esc((err && err.message) || '上載失敗')}</b></div>`];
    if (isBySku) {
      lines.push('<div class="mt-1">偵測到檔名含 <code>By SKU</code>：此處只接受 <b>I14「By Shop」</b>（每店一行）報表，請從 Power BI 匯出「By Shop」版本後再試。</div>');
    }
    if (errors.length) {
      const items = errors.slice(0, 8).map((e) => {
        const prefix = e.row ? `第 ${e.row} 列` : '';
        const field = e.field ? `［${e.field}］` : '';
        const site = e.siteCode ? `（${e.siteCode}）` : '';
        return `<li>${esc(`${prefix}${field}${site} ${e.reason || ''}`.trim())}</li>`;
      }).join('');
      const more = errors.length > 8 ? `<li>…另有 ${errors.length - 8} 項錯誤</li>` : '';
      lines.push(`<ul class="mb-0 mt-1 ps-3">${items}${more}</ul>`);
    } else if (warnings.length) {
      lines.push(`<div class="mt-1 small">${esc(warnings.slice(0, 5).join('；'))}</div>`);
    }
    setResultHtml('stk_upload_result', 'error', lines.join(''));
  }

  function renderUploadResult(data, reportDate) {
    const batch = data.batch || {};
    const skipped = data.skipped || {};
    const warnings = Array.isArray(data.warnings) ? data.warnings : [];
    const unknown = Array.isArray(data.unknown_sites) ? data.unknown_sites : [];
    const rows = firstNum([batch.row_count, data.row_count]);
    const stores = firstNum([batch.store_count, data.store_count]);
    const skippedTotal = firstNum([skipped.total]);
    const cat = batch.data_category || ($('stk_category') || {}).value || 'p90d_0sales';

    const parts = [];
    parts.push(`已上載 <b>${esc(batch.report_date || reportDate)}</b>【<b>${esc(categoryLabel(cat))}</b>】（${esc(batch.report_kind_label || kindLabel(batch.report_kind || ($('stk_kind') || {}).value))}）`);
    if (stores !== null) parts.push(`<b>${fmtInt(stores)}</b> 間店`);
    if (rows !== null) parts.push(`<b>${fmtInt(rows)}</b> 行`);
    if (data.replaced) parts.push('已取代同日期同類別舊批次');
    if (skippedTotal) {
      const detail = [];
      if (num(skipped.total)) detail.push(`Total 合計 ${fmtInt(skipped.total)}`);
      if (num(skipped.blank)) detail.push(`空白 ${fmtInt(skipped.blank)}`);
      if (num(skipped.footer)) detail.push(`頁腳 ${fmtInt(skipped.footer)}`);
      parts.push(`略過 ${fmtInt(skippedTotal)} 列${detail.length ? `（${detail.join('、')}）` : ''}`);
    }
    setResultHtml('stk_upload_result', unknown.length || warnings.length ? 'warning' : 'success', `${parts.join('，')}。`);

    const extra = [];
    if (warnings.length) extra.push(warnings.join('；'));
    if (unknown.length) {
      const list = unknown.slice(0, 20).map((s) => esc(String(s))).join('、');
      extra.push(`以下 ${unknown.length} 個 Site Code 不在門店主檔，已照樣入庫但不會對應店舖帳戶：${list}${unknown.length > 20 ? ' 等' : ''}`);
    }
    if (extra.length) {
      setResultHtml('stk_batch_error', 'warning', extra.map((t) => `<div>${t}</div>`).join(''));
    } else {
      setResult('stk_batch_error', 'info', '');
    }
  }

  /* ==================== 摘要 / KPI / 趨勢 ==================== */

  function normalizedSeries(data) {
    const list = Array.isArray(data && data.series) ? data.series.slice() : [];
    return list
      .filter((row) => row && row.report_date)
      .sort((a, b) => String(a.report_date).localeCompare(String(b.report_date)));
  }

  function latestPoint() {
    const series = normalizedSeries(summaryCache);
    return series.length ? series[series.length - 1] : null;
  }

  async function loadSummary() {
    const note = $('stk_summary_note');
    try {
      const data = (await aFetch('/api/admin/stock/summary')) || {};
      summaryCache = data;
      const series = normalizedSeries(data);
      if (note) note.textContent = series.length ? `${series.length} 期資料` : '未上載任何報表';
      setResult('stk_kpi_error', 'info', '');
      renderKpi(data, series);
      renderMtd();
      renderChart(data, series);
      void loadChartStoreOptions();
      if (chartStoreSite) void loadChartStoreView(chartStoreSite);
      if (!selectedWeek) selectedWeek = series.length ? String(series[series.length - 1].report_date).slice(0, 10) : '';
    } catch (err) {
      summaryCache = null;
      if (note) note.textContent = '載入失敗';
      setResult('stk_kpi_error', 'error', `未能載入存貨摘要：${err.message}`);
      setResult('stk_mtd_error', 'error', `未能載入當月排名：${err.message}`);
      const mtdRank = $('stk_mtd_rank');
      if (mtdRank) mtdRank.innerHTML = '<div class="text-secondary small">未能載入當月排名。</div>';
      const mtdNote = $('stk_mtd_note');
      if (mtdNote) mtdNote.textContent = '載入失敗';
      setResult('stk_chart_error', 'error', err.message);
      const kpi = $('stk_kpi');
      if (kpi) kpi.innerHTML = '<div class="stk-kpi stk-kpi--wide"><div class="stk-kpi-value">—</div><div class="stk-kpi-label">未能載入 KPI</div></div>';
    }
  }

  function kpiCard(label, value, sub, tone, subNote) {
    const subHtml = [sub || '', subNote || ''].filter(Boolean).join('｜');
    return `<div class="stk-kpi">
      <div class="stk-kpi-value ${tone || ''}">${value}</div>
      <div class="stk-kpi-label">${label}</div>
      ${subHtml ? `<div class="stk-kpi-sub">${subHtml}</div>` : ''}
    </div>`;
  }

  function renderKpi(data, series) {
    const wrap = $('stk_kpi');
    const note = $('stk_kpi_note');
    if (!wrap) return;
    if (!series.length) {
      wrap.innerHTML = '<div class="stk-kpi stk-kpi--wide"><div class="stk-kpi-value">—</div><div class="stk-kpi-label">尚未上載任何存貨報表</div><div class="stk-kpi-sub">用上方表單上載 I14「By Shop」Excel 後，這裡會顯示最新一期的 KPI。</div></div>';
      if (note) note.textContent = '—';
      return;
    }
    const last = series[series.length - 1];
    const prev = series.length > 1 ? series[series.length - 2] : null;
    const kpi = (data && data.kpi) || {};
    const soh = firstNum([kpi.total_soh, kpi.shop_stock_value, kpi.soh, last.total_soh]);
    const excess = firstNum([kpi.total_excess, kpi.deadstock_value, kpi.excess_value, last.total_excess]);
    const ratio = firstNum([kpi.ratio, last.ratio]);
    const prevRatio = prev ? firstNum([prev.ratio]) : null;
    const wow = firstNum([kpi.wow_delta_pt, last.wow_delta_pt]) ?? (ratio !== null && prevRatio !== null ? ratio - prevRatio : null);
    const stores = firstNum([kpi.store_count, last.store_count]);

    const reportDate = String(kpi.report_date || last.report_date || '').slice(0, 10);
    const reportKind = kpi.report_kind_label || last.report_kind_label
      || kindLabel(kpi.report_kind || last.report_kind);
    const ratioZero = soh === 0 && ratio === null;
    const hasDItem = Boolean(kpi.has_d_item ?? last.has_d_item);
    const dItemQty = firstNum([kpi.total_d_item_qty, last.total_d_item_qty]);
    const dItemValue = firstNum([kpi.total_d_item_value, last.total_d_item_value]);
    const dItemTurnday = firstNum([kpi.d_item_turnday, last.d_item_turnday]);
    const dItemRatio = firstNum([kpi.d_item_ratio, last.d_item_ratio]);
    const dItemWow = firstNum([kpi.d_item_wow_delta_pt, last.d_item_wow_delta_pt]);

    const ovsRatio = firstNum([kpi.ovs_carry_ratio, last.ovs_carry_ratio]);
    const prevOvsRatio = prev ? firstNum([prev.ovs_carry_ratio]) : null;
    const ovsWow = firstNum([kpi.ovs_carry_ratio_wow_delta_pt])
      ?? (ovsRatio !== null && prevOvsRatio !== null ? (ovsRatio - prevOvsRatio) * 100 : null);
    const rfTotal = firstNum([kpi.total_rf_sku, last.total_rf_sku]);
    const prevRfTotal = prev ? firstNum([prev.total_rf_sku]) : null;
    const rfDelta = firstNum([kpi.rf_sku_delta, last.rf_sku_delta])
      ?? (rfTotal !== null && prevRfTotal !== null ? rfTotal - prevRfTotal : null);
    const rfStores = firstNum([kpi.rf_store_count, last.rf_store_count]) ?? 0;

    wrap.innerHTML = [
      kpiCard('店舖存貨值合計 (SOH)', fmtMoney(soh),
        `不良存貨值 ${fmtMoney(excess)}`),
      kpiCard('不良存貨佔比（P90D 0 Sales）', ratioZero ? '—' : fmtRatio(ratio),
        ratioZero ? '店舖存貨值為 0（除零）' : (prev ? `上期 ${fmtRatio(prevRatio)}` : '只有 1 期資料'),
        '',
        !ratioZero && wow !== null ? deltaNote(wow, '較上期') : ''),
      kpiCard('不良 SKU ÷ 店內貨品', fmtRatio(ovsRatio),
        ovsRatio === null ? '暫無有效 SKU Carry 數據' : (prevOvsRatio !== null ? `上期 ${fmtRatio(prevOvsRatio)}` : '只有 1 期資料'),
        '',
        ovsRatio !== null && ovsWow !== null ? deltaNote(ovsWow, '較上期') : ''),
      kpiCard('D item 佔比', hasDItem ? fmtRatio(dItemRatio) : '—',
        hasDItem ? `存貨值 ${fmtMoney(dItemValue)}` : '尚未上載 D item 報表',
        '',
        hasDItem && dItemWow !== null ? deltaNote(dItemWow, '較上期') : ''),
      kpiCard('D item 存貨 / 周轉', hasDItem ? `${fmtInt(dItemQty)} 件` : '—',
        hasDItem && dItemTurnday !== null ? `Turnday ${fmtInt(dItemTurnday)} 日（90D COGS）` : (hasDItem ? '無周轉日數' : '尚未上載 D item 報表')),
      kpiCard('RF SKU 合計（自動補貨）', fmtInt(rfTotal),
        rfTotal === null
          ? '暫無有效 RF 數據'
          : `較上期 ${fmtSignedInt(rfDelta)}${stores !== null ? `｜覆蓋 ${fmtInt(rfStores)}/${fmtInt(stores)} 店` : ''}`),
    ].join('');

    if (note) {
      const avg = num(data && data.company_avg_ratio);
      const bits = [
        reportDate ? `${reportDate}（${reportKind}）` : '',
        stores !== null ? `${fmtInt(stores)} 店` : '',
        `${series.length} 期資料`,
        avg !== null ? `全公司加權 ${fmtRatio(avg)}` : '',
      ].filter(Boolean);
      note.textContent = bits.join('｜');
    }
  }

  /* ==================== 當月 MTD 每店排名 ==================== */

  /** 排行榜篩選：OM 與 Shop Nature（空字串 = 全部）；只影響排行榜視圖，不影響店舖佔比 */
  const MTD_NATURE_LABELS = { local: '民生區', mix: '混合區', tourist: '遊客區' };

  /** 用該期資料重建 OM 下拉；選項沒變就不重寫 DOM，免得每次重畫都搶焦點 */
  function syncRankOmOptions(rows) {
    const sel = $('stk_rank_om');
    if (!sel) return;
    const oms = [...new Set(rows.map((row) => String(row.om || '').trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'en'));
    if (!oms.includes(rankOm)) rankOm = '';
    const signature = oms.join('\u0000');
    if (sel.dataset.signature !== signature) {
      sel.innerHTML = '<option value="">全部 OM</option>'
        + oms.map((om) => `<option value="${escAttr(om)}">${esc(om)}</option>`).join('');
      sel.dataset.signature = signature;
    }
    sel.value = rankOm;
  }

  /** 用該期資料重建店舖佔比的 OM 下拉；與排行榜的 OM 篩選各自獨立，選中 OM 消失時回落全部 */
  function syncShareOmOptions(rows) {
    const sel = $('stk_share_om');
    if (!sel) return;
    const oms = [...new Set(rows.map((row) => String(row.om || '').trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'en'));
    if (!oms.includes(shareOm)) shareOm = '';
    const signature = oms.join('\u0000');
    if (sel.dataset.signature !== signature) {
      sel.innerHTML = '<option value="">全部 OM</option>'
        + oms.map((om) => `<option value="${escAttr(om)}">${esc(om)}</option>`).join('');
      sel.dataset.signature = signature;
    }
    sel.value = shareOm;
  }

  function filterRankRows(rows) {
    return rows.filter((row) => {
      if (rankOm && String(row.om || '').trim() !== rankOm) return false;
      if (rankNature && natureGroupKey(row.shop_nature) !== rankNature) return false;
      return true;
    });
  }

  function renderMtdRanking() {
    const wrap = $('stk_mtd_rank_body') || $('stk_mtd_rank');
    const note = $('stk_mtd_note');
    if (!wrap) return;
    setResult('stk_mtd_error', 'info', '');

    const isSku = groupMetric === 'sku';
    const isDItem = groupMetric === 'd_item';

    if (!mtdWeekDate) {
      const hasSeries = normalizedSeries(summaryCache).length > 0;
      if (note) note.textContent = hasSeries ? '載入 MTD 排名…' : '尚未有存貨報表';
      wrap.innerHTML = `<div class="text-secondary small">${hasSeries ? '載入 MTD 排名…' : '上載存貨報表後會顯示當月排名。'}</div>`;
      return;
    }

    const period = mtdPeriodInfo || {
      date: mtdWeekDate,
      month: mtdWeekDate.slice(0, 7),
      is_current_month: true,
    };
    const defs = {
      sku: {
        key: 'sku',
        label: '不良 SKU 佔比',
        hint: 'Σ不良 SKU ÷ ΣSKU Carry',
        pick: (row) => num(row.ovs_carry_ratio),
        wow: (row) => num(row.ovs_carry_delta_pt),
        detail: (row) => `${fmtInt(row.sku_count_0sale)} ÷ ${fmtInt(row.sku_carry_count)}`,
        alert: OVS_CARRY_RATIO_ALERT,
        color: COLOR_RF,
      },
      value: {
        key: 'value',
        label: '不良存貨值佔比',
        hint: 'Σ不良存貨值 ÷ Σ存貨值',
        pick: (row) => num(row.ratio),
        wow: (row) => num(row.wow_delta_pt),
        detail: (row) => `${fmtMoney(row.deadstock_value)} ÷ ${fmtMoney(row.shop_stock_value)}`,
        alert: 0.1,
        color: COLOR_MAIN,
      },
      d_item: {
        key: 'd_item',
        label: 'D item 佔比',
        hint: 'D item 存貨值 ÷ 全店存貨值',
        pick: (row) => num(row.d_item_ratio),
        wow: (row) => num(row.d_item_delta_pt),
        detail: (row) => {
          if (num(row.d_item_value) === null) return '未上載 D item';
          const bits = [`${fmtMoney(row.d_item_value)} ÷ ${fmtMoney(row.shop_stock_value)}`];
          const q = num(row.d_item_qty);
          const td = num(row.d_item_turnday);
          if (q !== null) bits.push(`${fmtInt(q)}件`);
          if (td !== null) bits.push(`${fmtInt(td)}日`);
          return bits.join(' · ');
        },
        alert: 0.15,
        color: COLOR_D_ITEM,
      },
    };
    const current = isSku ? defs.sku : isDItem ? defs.d_item : defs.value;
    const allRows = Array.isArray(mtdWeekRows) ? mtdWeekRows : [];
    syncRankOmOptions(allRows);
    const rows = filterRankRows(allRows);

    const scope = $('stk_rank_scope');
    if (scope) {
      const bits = [];
      if (rankOm) bits.push(`OM ${rankOm}`);
      if (rankNature) bits.push(MTD_NATURE_LABELS[rankNature] || rankNature);
      scope.textContent = bits.length
        ? `已篩選：${bits.join(' · ')}，${rows.length} / ${allRows.length} 店`
        : `全部 ${allRows.length} 店`;
    }

    if (!allRows.length) {
      if (note) note.textContent = `${mtdWeekDate} · 此期沒有店舖數據`;
      wrap.innerHTML = '<div class="text-secondary small">此期沒有店舖數據。</div>';
      return;
    }
    if (!rows.length) {
      if (note) note.textContent = `${mtdWeekDate} · 篩選後沒有店舖`;
      wrap.innerHTML = '<div class="text-secondary small">目前篩選沒有符合的店舖，請改選 OM 或 Shop Nature。</div>';
      return;
    }

    // 與 OM 綜合排名同一做法：兩個口徑各自計名次，目前口徑負責排序及加底色。
    // 名次只在目前篩選範圍（OM／Shop Nature）內計算；新店／上期無數據不排名。
    const bySite = (a, b) => String(a.site_code || '').localeCompare(String(b.site_code || ''));
    const rankScope = rows.filter((row) => !row.is_new);
    const ranks = { sku: new Map(), value: new Map(), d_item: new Map() };
    const assignRanks = (def) => {
      const ordered = rankScope
        .filter((row) => def.pick(row) !== null)
        .sort((a, b) => (def.pick(b) || 0) - (def.pick(a) || 0) || bySite(a, b));
      let lastValue = null;
      let lastRank = 0;
      ordered.forEach((row, index) => {
        const value = def.pick(row);
        if (lastValue !== null && value === lastValue) {
          ranks[def.key].set(row, lastRank);
        } else {
          ranks[def.key].set(row, index + 1);
          lastValue = value;
          lastRank = index + 1;
        }
      });
    };
    assignRanks(defs.sku);
    assignRanks(defs.value);
    assignRanks(defs.d_item);

    const hasDItemInWeek = allRows.some((row) => num(row.d_item_ratio) !== null);
    const showDItemCol = isDItem || hasDItemInWeek;

    const excluded = rows.filter((row) => row.is_new).length;
    const ranked = rankScope
      .filter((row) => current.pick(row) !== null)
      .sort((a, b) => (current.pick(b) || 0) - (current.pick(a) || 0) || bySite(a, b))
      .slice(0, 15);

    const monthNote = period.is_current_month ? '' : `（本月尚未上載，顯示最新月份 ${period.month}）`;
    const filterNote = (rankOm || rankNature) ? `（已篩選 ${rows.length} 店）` : '';
    if (note) {
      note.textContent = `${mtdWeekDate}${monthNote} · ${ranked.length} 店入榜${filterNote} · 按${current.label}由高至低${excluded ? ` · 已排除 ${excluded} 間新店／上期無數據` : ''}`;
    }
    if (!ranked.length) {
      wrap.innerHTML = `<div class="text-secondary small">${isDItem && !hasDItemInWeek
        ? `此期（${esc(mtdWeekDate)}）尚未上載 D item Value 報表，請於上方選擇「D item Value」類別上載同日檔案。`
        : rows.length
          ? '此期沒有可參與排名的店舖（全部為新店，或比率缺值）。'
          : '目前篩選沒有符合的店舖。'}</div>`;
      return;
    }

    // 兩欄各自用該口徑在篩選範圍內的最大值做滿格，與 OM 綜合排名一致
    const maxOf = (def) => rankScope.reduce((max, row) => {
      const value = def.pick(row);
      return value !== null && value > max ? value : max;
    }, 0);
    const maxSku = maxOf(defs.sku);
    const maxValue = maxOf(defs.value);
    const maxDItem = maxOf(defs.d_item);

    const metricCell = (row, def, max, isCurrent) => {
      const ratio = def.pick(row);
      const rank = ranks[def.key].get(row);
      const width = ratio === null || max <= 0
        ? 0
        : Math.max(1.5, Math.min(100, (ratio / max) * 100));
      const alarm = ratio !== null && ratio >= def.alert;
      return `<td class="text-end stk-om-metric${isCurrent ? ' is-current' : ''}">
        <div class="stk-om-ratio-line">
          <span class="stk-om-ratio${alarm ? ' text-danger' : ''}">${fmtRatio(ratio)}</span>
          <span class="stk-om-rank${rank ? '' : ' is-empty'}" title="${escAttr(`${def.label}名次（1 = 最高）`)}">${rank ? `#${rank}` : '—'}</span>
        </div>
        <span class="stk-om-track"><i style="width:${width.toFixed(1)}%;background:${alarm ? '#c0392b' : def.color}"></i></span>
        <div class="stk-om-detail">${def.detail(row)}</div>
      </td>`;
    };

    wrap.innerHTML = `<div class="table-responsive stk-mtd-wrap">
      <table class="table table-vcenter table-hover card-table stk-mtd-table">
        <thead><tr>
          <th scope="col">#</th>
          <th scope="col">Site</th>
          <th scope="col">店舖名稱</th>
          <th scope="col">OM</th>
          <th scope="col">Shop Nature</th>
          <th scope="col" class="text-end${isSku ? ' is-current' : ''}">${defs.sku.label}<small>${defs.sku.hint}</small></th>
          <th scope="col" class="text-end${!isSku && !isDItem ? ' is-current' : ''}">${defs.value.label}<small>${defs.value.hint}</small></th>
          ${showDItemCol ? `<th scope="col" class="text-end${isDItem ? ' is-current' : ''}">${defs.d_item.label}<small>${defs.d_item.hint}</small></th>` : ''}
          <th scope="col" class="text-end" title="上方選定口徑與上一期的百分點差；切換口徑可看另一欄的變化">與上期<small>現行口徑</small></th>
        </tr></thead>
        <tbody>
          ${ranked.map((row) => {
            const rank = ranks[current.key].get(row);
            const wow = current.wow(row);
            return `<tr class="stk-mtd-row" data-stk-mtd-site="${escAttr(row.site_code || '')}" data-stk-mtd-date="${escAttr(mtdWeekDate)}" title="按一下查看 ${escAttr(row.site_code || '')} 的明細">
              <td class="stk-om-pos">${rank ? `#${rank}` : '—'}</td>
              <td class="stk-mtd-site">${esc(row.site_code || '')}</td>
              <td class="stk-mtd-shop">${esc(shopLabel(row))}</td>
              <td class="stk-mtd-meta">${esc(row.om || '—')}</td>
              <td class="stk-mtd-meta" title="${escAttr(natureTitle(row.shop_nature))}">${esc(row.shop_nature || '—')}</td>
              ${metricCell(row, defs.sku, maxSku, isSku)}
              ${metricCell(row, defs.value, maxValue, !isSku && !isDItem)}
              ${showDItemCol ? metricCell(row, defs.d_item, maxDItem, isDItem) : ''}
              <td class="text-end ${wowClass(wow)}">${wow === null ? '—' : `${wowArrow(wow)}${fmtPt(wow)}`}</td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>`;
  }

  /* ---- 店舖佔比：按 Shop Nature 分組的柱狀排名（OM 式三組並排、整張圖橫向滑動） ---- */

  const MTD_RANK_DESC = '以本月最新一期快照計（MTD）；排行榜同時列出兩個口徑：<b>不良 SKU 佔比</b>（Σ不良 SKU ÷ ΣSKU Carry）與 <b>不良存貨值佔比</b>（Σ不良存貨值 ÷ Σ存貨值）。按上方選定口徑由高至低排序，該欄會加底色並顯示名次（1 = 最高），另一欄作參考。每店比率 = 該店自身分子 ÷ 分母，不是全公司加權（全公司加權見上方 KPI）。新店／上期無數據不參與排名，但仍計入全公司合計。';
  const MTD_SHARE_DESC = '以本月最新一期快照計（MTD）；按報表 Shop Nature（Local／Mix／Tourist）分成民生區／混合區／遊客區，可用 OM 下拉只看某位 OM 管轄的店舖。「全部」時上方顯示三組的店數／加權／最高摘要，下面用一條連續棒圖列出全部店舖（按比率由高至低、共用同一比例尺），可用分區按鈕只看其中一組。柱頂為百分比，整張圖可橫向滑動睇全部店舖；斜紋柱為新店／上期無數據，仍列出但不宜直接比較。';
  const MTD_OM_DESC = '以本月最新一期快照計（MTD）；每位 OM 的比率 = <b>Σ轄下所有店舖分子 ÷ Σ所有店舖分母</b>（加權，不是各店平均），新店照計入加權合計。排行榜按上方口徑由高至低（第 1 位比率最高）；表內同時列出另一口徑與其名次作參考。OM 名旁同時列出新店及遊客／混合／民生店數。按「看店舖」會切到店舖佔比並只顯示該 OM 管轄的店舖。';
  const MTD_SHARE_GROUPS = [
    { key: 'local', label: '民生區' },
    { key: 'mix', label: '混合區' },
    { key: 'tourist', label: '遊客區' },
  ];

  /** OM 綜合排名每行顯示的店舖類型（跟日常講法：遊客、混合、民生） */
  const MTD_OM_NATURE_META = [
    { key: 'tourist', label: '遊客' },
    { key: 'mix', label: '混合' },
    { key: 'local', label: '民生' },
  ];

  /** 報表 Shop Nature 歸一化（與後端 normalizeShopNature 同一套；未知值保留，不會被靜默丟棄） */
  function natureGroupKey(value) {
    const raw = String(value ?? '').trim();
    const normalized = raw.toLowerCase().replace(/[\s_-]+/g, ' ');
    if (['local', 'non tourist', 'nontourist', 'resident', '民生區', '本地客'].includes(normalized)) return 'local';
    if (['mix', 'mixed', '混合區', '混合'].includes(normalized)) return 'mix';
    if (['tourist', '遊客區'].includes(normalized)) return 'tourist';
    if (!raw) return 'unassigned';
    return `nature:${raw}`;
  }

  /** 分區篩選按鈕的選中狀態（全部／民生區／混合區／遊客區） */
  function applyShareNature() {
    document.querySelectorAll('[data-stk-share-nature]').forEach((btn) => {
      const active = btn.dataset.stkShareNature === shareNature;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function applyMtdView() {
    const rank = $('stk_mtd_rank');
    const share = $('stk_mtd_share');
    const om = $('stk_mtd_om');
    const desc = $('stk_mtd_desc');
    if (rank) rank.hidden = mtdView !== 'rank';
    if (share) share.hidden = mtdView !== 'share';
    if (om) om.hidden = mtdView !== 'om';
    if (desc) {
      desc.innerHTML = mtdView === 'share' ? MTD_SHARE_DESC
        : mtdView === 'om' ? MTD_OM_DESC
          : MTD_RANK_DESC;
    }
    updateMtdTitle();
    applyShareNature();
    document.querySelectorAll('[data-stk-mtd-view]').forEach((btn) => {
      const active = btn.dataset.stkMtdView === mtdView;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  /** 標題跟隨視圖與口徑：OM 綜合排名標題固定，其餘顯示目前口徑。 */
  function updateMtdTitle() {
    const title = $('stk_mtd_title');
    if (!title) return;
    const metricLabel = groupMetric === 'sku'
      ? '不良 SKU 佔比'
      : groupMetric === 'd_item'
        ? 'D item 佔比'
        : '不良存貨值佔比';
    const viewLabel = mtdView === 'om' ? 'OM 綜合排名' : `${metricLabel}排名`;
    if (!mtdWeekDate) {
      title.textContent = `最新月份 MTD ${viewLabel}`;
      return;
    }
    const period = mtdPeriodInfo || {
      date: mtdWeekDate,
      month: mtdWeekDate.slice(0, 7),
      is_current_month: true,
    };
    title.textContent = period.is_current_month
      ? `當月 MTD ${viewLabel}`
      : `最新月份 MTD ${viewLabel}（${period.month}）`;
  }

  /** 三個 MTD 視圖＋兩張 S27 診斷圖一齊畫 */
  function renderMtd() {
    renderMtdRanking();
    renderMtdShare();
    renderMtdOm();
    applyMtdView();
    renderDiagnostics();
  }

  /**
   * 店舖佔比：每組列出「全部」店舖（跟報表），柱高以該組最高值為滿格。
   * 缺值（無 SKU Carry／不良 SKU 數）排在每組最後並顯示「—」，不會當成 0% 參與比較。
   */
  function renderMtdShare() {
    const wrap = $('stk_mtd_share');
    if (!wrap) return;
    const body = $('stk_share_body');
    const note = $('stk_share_note');
    const target = body || wrap;
    const isSku = groupMetric === 'sku';
    const isDItem = groupMetric === 'd_item';
    const pick = isSku ? (row) => num(row.ovs_carry_ratio) : isDItem ? (row) => num(row.d_item_ratio) : (row) => num(row.ratio);
    const numOf = isSku ? (row) => num(row.sku_count_0sale) : isDItem ? (row) => num(row.d_item_value) : (row) => num(row.deadstock_value);
    const denOf = isSku ? (row) => num(row.sku_carry_count) : (row) => num(row.shop_stock_value);
    const allRows = Array.isArray(mtdWeekRows) ? mtdWeekRows : [];
    syncShareOmOptions(allRows);
    const rows = shareOm
      ? allRows.filter((row) => String(row.om || '').trim() === shareOm)
      : allRows;
    if (note) note.textContent = '';

    if (!mtdWeekDate || !allRows.length) {
      target.innerHTML = `<div class="text-secondary small">${mtdWeekDate
        ? '此期沒有店舖數據。'
        : '上載存貨報表後會顯示店舖佔比。'}</div>`;
      return;
    }
    if (!rows.length) {
      if (note) note.textContent = `OM ${shareOm} 此期沒有店舖`;
      target.innerHTML = `<div class="text-secondary small">此期 OM ${esc(shareOm)} 沒有店舖數據。</div>`;
      return;
    }

    const buckets = new Map();
    for (const row of rows) {
      const key = natureGroupKey(row.shop_nature);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(row);
    }
    const allGroups = MTD_SHARE_GROUPS
      .filter((def) => buckets.has(def.key))
      .map((def) => ({ ...def, rows: buckets.get(def.key) }));
    for (const [key, list] of buckets) {
      if (MTD_SHARE_GROUPS.some((def) => def.key === key)) continue;
      allGroups.push({
        key,
        label: key === 'unassigned' ? '未填 Shop Nature' : String(list[0].shop_nature || '').trim(),
        rows: list,
      });
    }

    const selected = MTD_SHARE_GROUPS.find((def) => def.key === shareNature);
    const selectedExists = !!selected && allGroups.some((group) => group.key === selected.key);
    const groups = selectedExists
      ? allGroups.filter((group) => group.key === selected.key)
      : allGroups;
    if (!groups.length) {
      target.innerHTML = '<div class="text-secondary small">此期沒有任何分區資料。</div>';
      return;
    }

    const alert = isSku ? OVS_CARRY_RATIO_ALERT : isDItem ? 0.15 : 0.1;
    const color = isSku ? COLOR_RF : isDItem ? COLOR_D_ITEM : COLOR_MAIN;
    const detailLabel = isSku ? '不良 SKU ÷ SKU Carry' : isDItem ? 'D item 存貨值 ÷ 全店存貨值' : '不良存貨值 ÷ 店舖存貨值';

    const sortRows = (list) => list.slice().sort((a, b) => {
      const av = pick(a);
      const bv = pick(b);
      if (av === null && bv === null) return String(a.site_code || '').localeCompare(String(b.site_code || ''));
      if (av === null) return 1;
      if (bv === null) return -1;
      if (bv !== av) return bv - av;
      return String(a.site_code || '').localeCompare(String(b.site_code || ''));
    });

    const shareNatureLabel = (row) => {
      const key = natureGroupKey(row.shop_nature);
      const def = MTD_SHARE_GROUPS.find((group) => group.key === key);
      if (def) return def.label;
      if (key === 'unassigned') return '未填 Shop Nature';
      return String(row.shop_nature || '').trim() || '未填 Shop Nature';
    };

    const statsFor = (group) => {
      const sorted = sortRows(group.rows);
      const usable = sorted.filter((row) => pick(row) !== null);
      const topValue = usable.length ? (pick(usable[0]) || 0) : 0;
      const secondValue = usable.length > 1 ? (pick(usable[1]) || 0) : topValue;
      // 離群（最大 > 次大 × 2）時改用次大值做滿格：否則一間異常店會把其餘店壓成貼底矮柱。
      const scaleMax = topValue > 0 && secondValue > 0 && topValue > secondValue * 2
        ? secondValue
        : topValue;
      const capped = scaleMax < topValue;

      // 組加權 = Σ 分子 ÷ Σ 分母（缺值不當 0）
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
      return {
        group,
        sorted,
        usable,
        topValue,
        scaleMax,
        capped,
        weighted: hasNum && hasDen ? numSum / denSum : null,
        newCount: group.rows.filter((row) => row.is_new).length,
        missingCount: group.rows.length - usable.length,
      };
    };

    const colHtml = (row, scaleMax, capped) => {
      const ratio = pick(row);
      const n = numOf(row);
      const d = denOf(row);
      // 缺值留 2px 灰柱示意「有此店但無數據」，有效值最少 1.5% 讓 0% 仍可見
      const heightStyle = ratio === null || scaleMax <= 0
        ? '2px'
        : `${Math.max(1.5, Math.min(100, (ratio / scaleMax) * 100)).toFixed(1)}%`;
      const overflow = ratio !== null && capped && ratio > scaleMax * 1.02;
      const barColor = ratio === null ? '#c8d3de' : ratio >= alert ? '#c0392b' : color;
      const site = String(row.site_code || '');
      const fullName = shopLabel(row);
      const reason = row.new_reason === 'new_store' ? '新店（觀察期內）' : '上期無數據';
      const tip = [
        `${site} ${fullName}`.trim(),
        String(row.om || '').trim() ? `OM：${String(row.om || '').trim()}` : '',
        `Shop Nature：${shareNatureLabel(row)}`,
        ratio === null ? '比率缺值' : fmtRatio(ratio),
        `${detailLabel}：${isSku ? `${fmtInt(n)} ÷ ${fmtInt(d)}` : `${fmtMoney(n)} ÷ ${fmtMoney(d)}`}`,
        row.is_new ? `${reason}，不參與排行榜` : '',
      ].filter(Boolean).join('｜');
      return `<button type="button" class="stk-share-col${row.is_new ? ' is-new' : ''}${ratio === null ? ' is-missing' : ''}${overflow ? ' is-capped' : ''}"
        data-stk-mtd-site="${escAttr(site)}" data-stk-mtd-date="${escAttr(mtdWeekDate)}"
        title="${escAttr(tip)}" aria-label="${escAttr(tip)}">
        <span class="stk-share-plotarea">
          <i class="stk-share-bar" style="height:${heightStyle};background-color:${barColor}">${ratio === null ? '' : `<b class="stk-share-tip">${fmtRatio(ratio)}</b>`}</i>
        </span>
        <span class="stk-share-site">${esc(site)}</span>
        <span class="stk-share-shop" title="${escAttr(fullName)}">${esc(shortShop(fullName))}</span>
      </button>`;
    };

    const groupStats = allGroups.map(statsFor);

    const summaryHtml = (stats) => `<div class="stk-share-summary-item" role="listitem">
      <span class="stk-share-summary-name">${esc(stats.group.label)}</span>
      <span class="stk-share-summary-meta">${esc(`${stats.group.rows.length} 店`)}</span>
      <span class="stk-share-summary-meta is-total" title="Σ分子 ÷ Σ分母，不是各店平均">${esc(stats.weighted === null ? '加權 —' : `加權 ${fmtRatio(stats.weighted)}`)}</span>
      <span class="stk-share-summary-meta">${esc(stats.usable.length ? `最高 ${fmtRatio(stats.topValue)}` : '最高 —')}</span>
    </div>`;

    let chartHtml = '';
    if (selectedExists) {
      const stats = groupStats.find((item) => item.group.key === groups[0].key);
      const cols = stats.sorted.map((row) => colHtml(row, stats.scaleMax, stats.capped)).join('');
      const weightedTitle = 'Σ分子 ÷ Σ分母，不是各店平均';
      const metaBits = [
        { text: `${stats.group.rows.length} 店` },
        stats.weighted === null
          ? { text: '加權 —', title: weightedTitle }
          : { text: `加權 ${fmtRatio(stats.weighted)}`, total: true, title: weightedTitle },
        ...(stats.usable.length ? [{ text: `最高 ${fmtRatio(stats.topValue)}` }] : []),
        ...(stats.capped ? [{ text: '最高柱截斷' }] : []),
        ...(stats.newCount ? [{ text: `${stats.newCount} 間新店` }] : []),
        ...(stats.missingCount ? [{ text: `${stats.missingCount} 間缺值` }] : []),
      ];
      chartHtml = `<div class="stk-share" role="region" aria-label="店舖佔比，${esc(stats.group.label)}" tabindex="0">
        <section class="stk-share-group" style="flex-grow:1">
          <div class="stk-share-head">
            <span class="stk-share-group-name">${esc(stats.group.label)}</span>
            ${metaBits.map((item) => `<span class="stk-share-group-meta${item.total ? ' is-total' : ''}"${item.title ? ` title="${escAttr(item.title)}"` : ''}>${esc(item.text)}</span>`).join('')}
          </div>
          <div class="stk-share-plot-wrap"><div class="stk-share-plot">${cols}</div></div>
        </section>
      </div>`;
    } else {
      // 全部：一條連續棒圖（全體按比率排序），上方只保留三個分區摘要
      const allSorted = sortRows(groups.flatMap((group) => group.rows));
      const allUsable = allSorted.filter((row) => pick(row) !== null);
      const topValue = allUsable.length ? (pick(allUsable[0]) || 0) : 0;
      const secondValue = allUsable.length > 1 ? (pick(allUsable[1]) || 0) : topValue;
      const scaleMax = topValue > 0 && secondValue > 0 && topValue > secondValue * 2
        ? secondValue
        : topValue;
      const capped = scaleMax < topValue;
      const cols = allSorted.map((row) => colHtml(row, scaleMax, capped)).join('');
      chartHtml = `<div class="stk-share-summary" role="list" aria-label="${escAttr(shareOm ? `OM ${shareOm} 各 Shop Nature 摘要` : '各 Shop Nature 摘要')}">
        ${groupStats.map(summaryHtml).join('')}
      </div>
      <div class="stk-share" role="region" aria-label="店舖佔比，全部店舖按比率排序" tabindex="0">
        <section class="stk-share-group" style="flex-grow:1">
          <div class="stk-share-plot-wrap"><div class="stk-share-plot">${cols}</div></div>
        </section>
      </div>`;
    }

    if (selected && !selectedExists && note) {
      note.textContent = shareOm
        ? `OM ${shareOm} 此期沒有${selected.label}店舖，已顯示此 OM 的全部分區。`
        : `此期沒有${selected.label}店舖，已顯示全部分區。`;
    }
    if (note && !note.textContent) {
      const storeCount = groups.reduce((sum, group) => sum + group.rows.length, 0);
      const scrollHint = (!selectedExists || storeCount > 25) ? ' · 左右滑動' : '';
      const omPrefix = shareOm ? `OM ${shareOm} · ` : '';
      note.textContent = omPrefix + (selectedExists
        ? `${groups[0].label} · ${storeCount} 店`
        : `全部分區 · ${storeCount} 店`) + scrollHint;
    }

    const plotScope = shareOm ? `OM ${esc(shareOm)} 管轄店舖；` : '';
    const plotNote = plotScope + (selectedExists
      ? '此分區柱高獨立縮放；若某店遠高於同組，柱高改以次高值為滿格、超出者頂部加白線標示。斜紋柱為新店／上期無數據，仍列出但不宜直接比較。按一下任何一條柱可跳到該店明細。'
      : '全部店舖按比率由高至低排，柱高共用同一比例尺；上方顯示各 Shop Nature 的店數／加權／最高。若某店遠高於全體，柱高改以次高值為滿格、超出者頂部加白線標示。斜紋柱為新店／上期無數據，仍列出但不宜直接比較。按一下任何一條柱可跳到該店明細。');

    target.innerHTML = `${chartHtml}<p class="text-secondary small mt-2 mb-0">${plotNote}</p>`;
  }

  /* ---- OM 綜合排名：每位 OM 轄下所有店舖的分子／分母相加後排名 ---- */

  /**
   * 每位 OM 一行；比率一律用「Σ分子 ÷ Σ分母」加權（與全公司 KPI／group trend 一致），
   * 不是各店比率平均。新店照計入加權合計（與全公司 KPI 一致），只在店數旁標示。
   */
  function renderMtdOm() {
    const body = $('stk_om_body');
    const scope = $('stk_om_scope');
    if (!body) return;

    const isSku = groupMetric === 'sku';
    const isDItem = groupMetric === 'd_item';
    const defs = {
      sku: {
        key: 'sku',
        label: '不良 SKU 佔比',
        hint: 'Σ不良 SKU ÷ ΣSKU Carry',
        alert: OVS_CARRY_RATIO_ALERT,
        color: COLOR_RF,
        pick: (g) => g.skuRatio,
        detail: (g) => (g.hasSkuDen ? `${fmtInt(g.skuNum)} ÷ ${fmtInt(g.skuDen)}` : '—'),
      },
      value: {
        key: 'value',
        label: '不良存貨值佔比',
        hint: 'Σ不良存貨值 ÷ Σ存貨值',
        alert: 0.1,
        color: COLOR_MAIN,
        pick: (g) => g.valueRatio,
        detail: (g) => (g.hasValueDen ? `${fmtMoney(g.valueNum)} ÷ ${fmtMoney(g.valueDen)}` : '—'),
      },
      d_item: {
        key: 'd_item',
        label: 'D item 佔比',
        hint: 'ΣD item 存貨值 ÷ Σ全店存貨值',
        alert: 0.15,
        color: COLOR_D_ITEM,
        pick: (g) => g.dItemRatio,
        detail: (g) => (g.hasDItem && g.hasValueDen ? `${fmtMoney(g.dItemNum)} ÷ ${fmtMoney(g.valueDen)}` : '—'),
      },
    };
    const current = isSku ? defs.sku : isDItem ? defs.d_item : defs.value;
    const allRows = Array.isArray(mtdWeekRows) ? mtdWeekRows : [];

    if (!mtdWeekDate || !allRows.length) {
      if (scope) scope.textContent = '';
      body.innerHTML = `<div class="text-secondary small">${mtdWeekDate
        ? '此期沒有店舖數據。'
        : '上載存貨報表後會顯示 OM 綜合排名。'}</div>`;
      return;
    }

    // 以該期每店明細即時分組；未設定 OM 的店舖照列，避免加總與全公司數字對不上
    const unassignedKey = '\u0000unassigned';
    const groupMap = new Map();
    for (const row of allRows) {
      const om = String(row.om || '').trim();
      const key = om || unassignedKey;
      let group = groupMap.get(key);
      if (!group) {
        group = {
          key,
          om,
          isUnassigned: !om,
          label: om || '未設定 OM',
          rows: [],
          newCount: 0,
          natureCounts: { tourist: 0, mix: 0, local: 0 },
          natureOther: 0,
          skuNum: 0,
          skuDen: 0,
          hasSkuDen: false,
          valueNum: 0,
          valueDen: 0,
          hasValueDen: false,
          dItemNum: 0,
          hasDItem: false,
        };
        groupMap.set(key, group);
      }
      group.rows.push(row);
      if (row.is_new) group.newCount += 1;

      const nature = natureGroupKey(row.shop_nature);
      if (nature === 'tourist' || nature === 'mix' || nature === 'local') {
        group.natureCounts[nature] += 1;
      } else {
        group.natureOther += 1;
      }

      const skuCount = num(row.sku_count_0sale);
      if (skuCount !== null) group.skuNum += skuCount;
      const carry = num(row.sku_carry_count);
      if (carry !== null && carry > 0) {
        group.skuDen += carry;
        group.hasSkuDen = true;
      }

      // 與後端 group trend 一致：分母只計 SOH > 0，缺值分子不會當成 0 以外的數
      const soh = num(row.shop_stock_value);
      if (soh !== null && soh > 0) {
        group.valueDen += soh;
        group.hasValueDen = true;
        const excess = num(row.deadstock_value);
        if (excess !== null) group.valueNum += excess;
        const dItemVal = num(row.d_item_value);
        if (dItemVal !== null) {
          group.dItemNum += dItemVal;
          group.hasDItem = true;
        }
      }
    }

    const groups = [...groupMap.values()];
    for (const group of groups) {
      group.skuRatio = group.hasSkuDen ? group.skuNum / group.skuDen : null;
      group.valueRatio = group.hasValueDen ? group.valueNum / group.valueDen : null;
      group.dItemRatio = group.hasDItem && group.hasValueDen ? group.dItemNum / group.valueDen : null;
    }

    const labelCompare = (a, b) => String(a.label).localeCompare(String(b.label), 'zh-Hant');
    const assignRanks = (def) => {
      const ranked = groups
        .filter((group) => def.pick(group) !== null)
        .sort((a, b) => (def.pick(b) || 0) - (def.pick(a) || 0) || labelCompare(a, b));
      let lastValue = null;
      let lastRank = 0;
      ranked.forEach((group, index) => {
        const value = def.pick(group);
        if (lastValue !== null && value === lastValue) {
          group[`${def.key}Rank`] = lastRank;
        } else {
          group[`${def.key}Rank`] = index + 1;
          lastValue = value;
          lastRank = index + 1;
        }
      });
    };
    assignRanks(defs.sku);
    assignRanks(defs.value);
    assignRanks(defs.d_item);
    const showDItemCol = isDItem || groups.some((g) => g.dItemRatio !== null);

    const sorted = groups.slice().sort((a, b) => {
      const av = current.pick(a);
      const bv = current.pick(b);
      if (av === null && bv === null) return labelCompare(a, b);
      if (av === null) return 1;
      if (bv === null) return -1;
      if (bv !== av) return bv - av;
      return labelCompare(a, b);
    });

    const companySkuNum = groups.reduce((sum, group) => sum + group.skuNum, 0);
    const companySkuDen = groups.reduce((sum, group) => sum + group.skuDen, 0);
    const companyValueNum = groups.reduce((sum, group) => sum + group.valueNum, 0);
    const companyValueDen = groups.reduce((sum, group) => sum + group.valueDen, 0);
    const companyDItemNum = groups.reduce((sum, group) => sum + group.dItemNum, 0);
    const companyHasDItem = groups.some((group) => group.hasDItem);
    const companySku = companySkuDen > 0 ? companySkuNum / companySkuDen : null;
    const companyValue = companyValueDen > 0 ? companyValueNum / companyValueDen : null;
    const companyDItem = companyHasDItem && companyValueDen > 0 ? companyDItemNum / companyValueDen : null;
    const omCount = groups.filter((group) => !group.isUnassigned).length;
    const totalStores = groups.reduce((sum, group) => sum + group.rows.length, 0);
    const totalNew = groups.reduce((sum, group) => sum + group.newCount, 0);

    if (scope) {
      scope.textContent = [
        `${omCount} 位 OM${groups.some((group) => group.isUnassigned) ? '＋未設定' : ''} · ${totalStores} 店`,
        `全公司加權：SKU ${fmtRatio(companySku)} · 存貨值 ${fmtRatio(companyValue)}${companyDItem !== null ? ` · D item ${fmtRatio(companyDItem)}` : ''}`,
        `按${current.label}由高至低（第 1 位比率最高）`,
        totalNew ? `${totalNew} 間新店已計入加權` : '',
      ].filter(Boolean).join('｜');
    }

    const maxSku = Math.max(0, ...groups.map((group) => defs.sku.pick(group) ?? 0));
    const maxValue = Math.max(0, ...groups.map((group) => defs.value.pick(group) ?? 0));
    const maxDItem = Math.max(0, ...groups.map((group) => defs.d_item.pick(group) ?? 0));

    const metricCell = (group, def, max, isCurrent) => {
      const ratio = def.pick(group);
      const rank = group[`${def.key}Rank`];
      const width = ratio === null || max <= 0
        ? 0
        : Math.max(1.5, Math.min(100, (ratio / max) * 100));
      const alarm = ratio !== null && ratio >= def.alert;
      return `<td class="text-end stk-om-metric${isCurrent ? ' is-current' : ''}">
        <div class="stk-om-ratio-line">
          <span class="stk-om-ratio${alarm ? ' text-danger' : ''}">${fmtRatio(ratio)}</span>
          <span class="stk-om-rank${rank ? '' : ' is-empty'}" title="${escAttr(`${def.label}名次（1 = 最高）`)}">${rank ? `#${rank}` : '—'}</span>
        </div>
        <span class="stk-om-track"><i style="width:${width.toFixed(1)}%;background:${alarm ? '#c0392b' : def.color}"></i></span>
        <div class="stk-om-detail">${def.detail(group)}</div>
      </td>`;
    };

    body.innerHTML = `<div class="table-responsive stk-om-wrap">
      <table class="table table-vcenter table-hover card-table stk-om-table">
        <thead><tr>
          <th scope="col">#</th>
          <th scope="col">OM</th>
          <th scope="col" class="text-end">店數</th>
          <th scope="col" class="text-end${isSku ? ' is-current' : ''}">${defs.sku.label}<small>${defs.sku.hint}</small></th>
          <th scope="col" class="text-end${!isSku && !isDItem ? ' is-current' : ''}">${defs.value.label}<small>${defs.value.hint}</small></th>
          ${showDItemCol ? `<th scope="col" class="text-end${isDItem ? ' is-current' : ''}">${defs.d_item.label}<small>${defs.d_item.hint}</small></th>` : ''}
          <th scope="col"></th>
        </tr></thead>
        <tbody>
          ${sorted.map((group) => {
            const rank = group[`${current.key}Rank`];
            const newHint = group.newCount ? `${group.newCount} 間新店` : '';
            const natureHint = MTD_OM_NATURE_META
              .map((def) => `${def.label} ${group.natureCounts[def.key]}`)
              .join(' · ');
            const natureTitle = MTD_OM_NATURE_META
              .map((def) => `${def.label}舖 ${group.natureCounts[def.key]} 間`)
              .join('、') + (group.natureOther ? `、未分類 ${group.natureOther} 間` : '');
            return `<tr class="stk-om-row${group.isUnassigned ? ' is-unassigned' : ''}">
              <td class="stk-om-pos">${rank ? `#${rank}` : '—'}</td>
              <td>
                <div class="stk-om-name">${esc(group.label)}</div>
                <div class="stk-om-meta" title="${escAttr(natureTitle)}">${newHint ? `${newHint} · ` : ''}${natureHint}</div>
              </td>
              <td class="text-end stk-om-stores">${group.rows.length}</td>
              ${metricCell(group, defs.sku, maxSku, isSku)}
              ${metricCell(group, defs.value, maxValue, !isSku && !isDItem)}
              ${showDItemCol ? metricCell(group, defs.d_item, maxDItem, isDItem) : ''}
              <td class="text-end">${group.isUnassigned
                ? '<span class="text-secondary small">—</span>'
                : `<button class="btn btn-sm" type="button" data-stk-om-share="${escAttr(group.om)}">看店舖</button>`}</td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>
    <p class="text-secondary small mt-2 mb-0">加權比率會把大店舖的影響放大，與「各店比率平均」不同；新店首期存貨通常偏高，已照計入加權並在 OM 名旁標示。遊客／混合／民生為該 OM 轄下店數（按報表 Shop Nature 分類）。按「看店舖」可切到店舖佔比並只顯示該 OM 的店舖。</p>`;
  }

  async function loadMtdWeek() {
    const period = mtdPeriodOf(normalizedSeries(summaryCache));
    if (!period) {
      mtdWeekDate = '';
      mtdWeekRows = [];
      mtdPeriodInfo = null;
      renderMtd();
      return;
    }
    mtdPeriodInfo = period;

    // 同一期已快取，或主明細剛好載入同一期：直接重用，避免重複 API 呼叫
    if (mtdWeekDate === period.date && mtdWeekRows.length) {
      renderMtd();
      return;
    }
    if (selectedWeek === period.date && weekRows.length) {
      mtdWeekDate = period.date;
      mtdWeekRows = weekRows;
      renderMtd();
      return;
    }

    setResult('stk_mtd_error', 'info', '');
    try {
      const data = (await aFetch(`/api/admin/stock/weeks/${encodeURIComponent(period.date)}`)) || {};
      mtdWeekDate = String(data.report_date || period.date).slice(0, 10);
      mtdWeekRows = Array.isArray(data.rows) ? data.rows : [];
      weekGraceDays = num(data.new_store_grace_days) ?? weekGraceDays;
    } catch (err) {
      mtdWeekDate = period.date;
      mtdWeekRows = [];
      setResult('stk_mtd_error', 'error', `未能載入當月排名：${err.message}`);
    }
    renderMtd();
  }

  /**
   * 佔比趨勢的 Y 軸範圍。開啟「放大波動」時，下限貼近數據最低點（例如由 8.0% 起），
   * 令 8%–12% 這種窄幅上落在圖上睇得出大起大跌；關閉時回空物件，圖表照舊由 0 起。
   * extraValues：虛線對照線之類不在 series 內、但一定要畫入範圍的值（否則虛線會跑出框外）。
   */
  function trendYRange(values, extraValues) {
    const chartApi = globalThis.ChartLite;
    if (!trendZoomY || !chartApi || typeof chartApi.niceRange !== 'function') return {};
    const list = (values || []).filter((v) => Number.isFinite(v));
    if (list.length < 2) return {};
    let lo = Math.min(...list);
    let hi = Math.max(...list);
    (extraValues || []).forEach((v) => {
      if (!Number.isFinite(v)) return;
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    });
    // 數值貼近 0（例如長期 0.1%）就不放大：0 起點本身已經睇得出變化，再放大只會失真
    if (!(lo > 0) || !(hi > lo)) return {};
    const span = hi - lo;
    // 先貼住數據本身對齊刻度（下限向下取整通常已提供少少留白，曲線可以佔滿高度）
    let range = chartApi.niceRange(lo, hi, 4);
    // 剛好對齊到刻度線的話，最高／最低點會壓在框線上 → 加留白再對齊一次
    const roomBelow = (lo - range.min) / (range.max - range.min);
    const roomAbove = (range.max - hi) / (range.max - range.min);
    if (roomAbove > 0.96 || roomBelow < 0.04) {
      range = chartApi.niceRange(
        Math.max(0, lo - span * 0.25),
        hi + Math.max(span * 0.25, hi * 0.002),
        4,
      );
    }
    // 對齊後下限仍然要真的高過 0，否則等於沒有放大
    if (!(range.min > 0) || !(range.max > hi)) return {};
    return { yMin: range.min, yMax: range.max };
  }

  function fmtRatioTip(numVal, denVal, isMoney) {
    if (numVal === null || denVal === null) return '';
    return isMoney
      ? `${fmtCompactMoney(numVal)} / ${fmtCompactMoney(denVal)}`
      : `${fmtInt(numVal)} / ${fmtInt(denVal)}`;
  }

  function fmtValueTip(ratioVal, denVal, isMoney) {
    const parts = [];
    if (ratioVal !== null) parts.push(fmtRatio(ratioVal));
    if (denVal !== null) parts.push(isMoney ? `全店 ${fmtCompactMoney(denVal)}` : `Carry ${fmtInt(denVal)}`);
    return parts.join(' · ');
  }

  const TREND_METRIC_DEFS = {
    ratio: {
      key: 'ratio',
      title: '核心指標趨勢（不良存貨 ÷ 店舖存貨）',
      name: '不良存貨佔比',
      fileTag: '佔比趨勢',
      isRatio: true,
      color: COLOR_MAIN,
      beforeColor: COLOR_BEFORE,
      companyPick: (row) => num(row.ratio),
      storePick: (row) => num(row.ratio),
      companyTip: (row) => fmtRatioTip(num(row.total_excess), num(row.total_soh), true),
      storeTip: (row) => fmtRatioTip(num(row.excess_value_0sale), num(row.shop_stock_value_cm), true),
      filterRow: () => true,
      showAvg: true,
      showShopTop: false,
      emptyText: '已有報表，但全部期數的店舖存貨值為 0（除零），暫時畫不出佔比走勢。',
      valueDef: {
        title: '核心指標趨勢（不良存貨值 $）',
        name: '不良存貨值',
        fileTag: '不良存貨值趨勢',
        isRatio: false,
        isMoney: true,
        companyPick: (row) => num(row.total_excess),
        storePick: (row) => num(row.excess_value_0sale),
        companyTip: (row) => fmtValueTip(num(row.ratio), num(row.total_soh), true),
        storeTip: (row) => fmtValueTip(num(row.ratio), num(row.shop_stock_value_cm), true),
        showAvg: false,
        showShopTop: true,
        emptyText: '所選期間沒有有效不良存貨值數據。',
      },
    },
    ovs_carry: {
      key: 'ovs_carry',
      title: '核心指標趨勢（不良存貨 SKU ÷ 店內貨品 Carry）',
      name: '不良 SKU ÷ Carry',
      fileTag: '不良SKU佔比趨勢',
      isRatio: true,
      color: COLOR_RF,
      beforeColor: COLOR_RF_BEFORE,
      companyPick: (row) => num(row.ovs_carry_ratio),
      storePick: (row) => num(row.ovs_carry_ratio),
      companyTip: (row) => fmtRatioTip(num(row.sku_count_0sale), num(row.total_sku_carry), false),
      storeTip: () => '',
      filterRow: () => true,
      showAvg: false,
      showShopTop: true,
      emptyText: '所選期間沒有有效比率數據（需要同時有不良存貨 SKU 數與有效 No. of SKU Carry）。',
      valueDef: {
        title: '核心指標趨勢（不良存貨 SKU 數）',
        name: '不良存貨 SKU',
        fileTag: '不良SKU數趨勢',
        isRatio: false,
        isMoney: false,
        companyPick: (row) => num(row.sku_count_0sale),
        storePick: (row) => num(row.sku_count_0sale),
        companyTip: (row) => fmtValueTip(num(row.ovs_carry_ratio), num(row.total_sku_carry), false),
        storeTip: () => '',
        showAvg: false,
        showShopTop: true,
        emptyText: '所選期間沒有有效不良存貨 SKU 數（單店走勢暫只提供比率）。',
      },
    },
    d_item: {
      key: 'd_item',
      title: '核心指標趨勢（D item 存貨值 ÷ 全店存貨值）',
      name: 'D item 佔比',
      fileTag: 'D_item佔比趨勢',
      isRatio: true,
      color: COLOR_D_ITEM,
      beforeColor: COLOR_D_ITEM_BEFORE,
      companyPick: (row) => num(row.d_item_ratio),
      storePick: (row) => num(row.d_item_ratio),
      companyTip: (row) => fmtRatioTip(num(row.total_d_item_value), num(row.total_soh), true),
      storeTip: (row) => fmtRatioTip(num(row.d_item_value), num(row.shop_stock_value_cm), true),
      filterRow: (row) => Boolean(row.has_d_item) || num(row.d_item_ratio) !== null,
      showAvg: false,
      showShopTop: false,
      emptyText: '所選期間尚未上載 D item Value 報表，請於上方展開「上載報表」並選擇「D item Value」類別上載。',
      valueDef: {
        title: '核心指標趨勢（D item 存貨值 $）',
        name: 'D item 存貨值',
        fileTag: 'D_item存貨值趨勢',
        isRatio: false,
        isMoney: true,
        companyPick: (row) => num(row.total_d_item_value),
        storePick: (row) => num(row.d_item_value),
        companyTip: (row) => fmtValueTip(num(row.d_item_ratio), num(row.total_soh), true),
        storeTip: (row) => fmtValueTip(num(row.d_item_ratio), num(row.shop_stock_value_cm), true),
        showAvg: false,
        showShopTop: false,
        emptyText: '所選期間尚未上載 D item Value 報表，請於上方展開「上載報表」並選擇「D item Value」類別上載。',
      },
    },
    rf_count: {
      key: 'rf_count',
      title: '核心指標趨勢（No. of RF SKU 自動補貨數）',
      name: 'RF SKU 合計',
      fileTag: 'RF_SKU趨勢',
      isRatio: false,
      color: COLOR_RF,
      beforeColor: COLOR_RF_BEFORE,
      companyPick: (row) => num(row.total_rf_sku),
      storePick: (row) => num(row.rf_sku_count),
      companyTip: () => '',
      storeTip: () => '',
      filterRow: () => true,
      showAvg: false,
      showShopTop: true,
      emptyText: '所選期間沒有有效 No. of RF SKU 資料；空白或無效值不會當作 0。',
    },
  };

  function currentTrendDef() {
    const base = TREND_METRIC_DEFS[trendMetric] || TREND_METRIC_DEFS.ratio;
    const unitEl = $('stk_trend_unit');
    if (unitEl) unitEl.hidden = !base.valueDef;
    const active = (trendUnit === 'val' && base.valueDef) ? { ...base, ...base.valueDef } : base;
    const isRatio = Boolean(active.isRatio);
    const isMoney = Boolean(active.isMoney);
    return {
      ...active,
      yFormat: (v) => (isRatio ? `${(Number(v) * 100).toFixed(1)}%` : (isMoney ? fmtCompactMoney(v) : fmtInt(v))),
      tipFormat: (v) => (isRatio ? fmtRatio(v) : (isMoney ? fmtMoney(v) : fmtInt(v))),
      labelFormat: (v) => (isRatio ? fmtRatio(v) : (isMoney ? fmtCompactMoney(v) : fmtInt(v))),
    };
  }

  function trendShopTopPoints(rows) {
    const pts = rows.map((row) => ({ date: row.report_date, value: num(row.store_count), show: true }));
    if (pts.length <= 14) return pts;
    let prev = null;
    let seen = false;
    pts.forEach((p, i) => {
      if (p.value === null) { p.show = false; return; }
      p.show = i === pts.length - 1 || !seen || p.value !== prev;
      seen = true;
      prev = p.value;
    });
    return pts;
  }

  function renderCompanyChart(data, series) {
    const el = $('stk_chart');
    const legend = $('stk_legend');
    const chartNote = $('stk_chart_note');
    const titleEl = $('stk_trend_title');
    if (!el) return;
    setResult('stk_chart_error', 'info', '');
    if (chartNote) chartNote.textContent = '';

    const def = currentTrendDef();
    const isRatio = def.isRatio;
    const formatVal = def.tipFormat;
    if (titleEl) titleEl.textContent = def.title;
    const zoomBtn = $('btn_stk_zoom_y');
    if (zoomBtn) zoomBtn.hidden = !isRatio;

    const allDates = series
      .map((row) => String(row.report_date || '').slice(0, 10))
      .filter(Boolean)
      .sort();
    const latestDate = allDates.length ? allDates[allDates.length - 1] : '';
    const cutoff = latestDate ? monthsBefore(latestDate, chartMonths) : '';
    const visible = cutoff
      ? series.filter((row) => String(row.report_date || '').slice(0, 10) >= cutoff)
      : series;
    const yearCutoff = chartMonths > 12 ? monthsBefore(latestDate, 12) : '';
    const chartApi = globalThis.ChartLite;
    const showLabel = chartApi?.weeklyLabelVisibility?.(visible) || (() => true);

    const filtered = visible.filter(def.filterRow);
    const points = filtered.map((row) => ({
      date: row.report_date,
      value: def.companyPick(row),
      tip: def.companyTip ? def.companyTip(row) : '',
      ...(def.showShopTop ? { showLabel: showLabel(row) } : {}),
    }));
    const hasYearPart = !!yearCutoff
      && points.some((row) => String(row.date || '').slice(0, 10) < yearCutoff);
    const usable = points.filter((p) => p.value !== null);

    if (!usable.length) {
      if (chartApi) chartApi.clear(el); else el.innerHTML = '';
      if (legend) legend.innerHTML = '';
      el.innerHTML = `<div class="ct-empty">${visible.length ? def.emptyText : '尚未上載任何存貨報表，趨勢圖會在第一次上載後出現。'}</div>`;
      return;
    }

    if (usable.length === 1) {
      if (chartApi) chartApi.clear(el); else el.innerHTML = '';
      if (legend) legend.innerHTML = `<span class="stk-legend-item"><i style="background:${def.color}"></i>${def.name}</span>`;
      el.innerHTML = `<div class="ct-empty">目前只有 1 期 ${def.name} 資料（${esc(String(usable[0].date).slice(0, 10))} ${formatVal(usable[0].value)}），上載下一期後會顯示走勢。</div>`;
      return;
    }

    const avg = def.showAvg ? num(data && data.company_avg_ratio) : null;
    const lastVal = usable[usable.length - 1].value;
    const showAvg = avg !== null && Math.abs(avg - lastVal) > 0.005;
    const yRange = isRatio ? trendYRange(usable.map((p) => p.value), showAvg ? [avg] : []) : {};

    if (legend) {
      const mainLabel = hasYearPart ? `最近 12 個月（${def.name}）` : (isRatio ? `${def.name}（加權）` : def.name);
      legend.innerHTML = `<span class="stk-legend-item"><i style="background:${def.color}"></i>${mainLabel}</span>`
        + (hasYearPart ? `<span class="stk-legend-item"><i style="background:${def.beforeColor}"></i>12 個月前（去年）</span>` : '')
        + (showAvg ? `<span class="stk-legend-item"><i class="stk-legend-dash" style="border-color:${COLOR_REF}"></i>全公司平均（加權）${fmtRatio(avg)}</span>` : '')
        + (def.showShopTop ? '<span class="stk-legend-item stk-legend-note">圖頂數字＝店舖數</span>' : '');
    }

    if (!chartApi) {
      el.innerHTML = '<div class="ct-empty">圖表元件未載入（/js/chart-lite.js），請重新整理頁面。</div>';
      return;
    }

    const chartSeries = [{
      key: def.key,
      label: def.name,
      color: def.color,
      splitDate: hasYearPart ? yearCutoff : '',
      colorBefore: def.beforeColor,
      points,
    }];
    if (showAvg) {
      chartSeries.push({
        key: 'avg',
        label: '全公司平均（加權）',
        color: COLOR_REF,
        dashed: true,
        points: points.map((p) => ({ date: p.date, value: avg })),
      });
    }

    chartApi.renderLine(el, {
      series: chartSeries,
      height: def.showShopTop ? 250 : 230,
      emptyText: `暫無${def.name}數據`,
      yFormat: def.yFormat,
      tipFormat: def.tipFormat,
      ...(def.showShopTop ? {
        valueLabels: true,
        labelSpacing: isRatio ? 44 : 52,
        labelFormat: def.labelFormat,
        topLabels: {
          label: '店舖數',
          color: '#1f2937',
          fontSize: 10,
          spacing: 30,
          format: (v) => fmtInt(v),
          points: trendShopTopPoints(visible),
        },
      } : {}),
      ariaLabel: `${def.name}趨勢，共 ${usable.length} 期，最新 ${formatVal(lastVal)}`,
      ...yRange,
    });

    const gaps = points.length - usable.length;
    if (chartNote) {
      const parts = [];
      if (yRange.yMin > 0) parts.push(`Y 軸由 ${fmtRatio(yRange.yMin)} 起（放大波動，不是 0 起點）。`);
      if (gaps) parts.push(`有 ${gaps} 期缺值（或存貨值為 0），該期斷線，不會當成 0。`);
      else parts.push('點或懸停圖表可看該期數值。');
      if (def.key === 'ovs_carry') {
        parts.push('分子 = No. of Overstock SKU (P90D 0 Sales)，分母 = No. of SKU Carry（RF + ND with Stock）；RF 轉 ND 而貨未清走時比率不變。');
      } else if (def.key === 'rf_count') {
        parts.push('RF = 自動補貨 SKU 數（參考指標，本身不代表好壞）。');
      }
      chartNote.textContent = parts.join(' ');
    }
    updateChartExportState();
  }

  /* ==================== 核心指標趨勢：自選店舖 ==================== */

  function chartStoreLabel(site) {
    const sel = $('stk_chart_store');
    if (!sel || !site) return site;
    const option = [...sel.options].find((opt) => opt.value === site);
    return option ? option.textContent : site;
  }

  function isSameStoreMode() {
    return chartStoreSite === SAME_STORE_VALUE;
  }

  function updateChartExportState() {
    const btn = $('btn_stk_export');
    if (!btn) return;
    if (isSameStoreMode()) {
      btn.textContent = '匯出同店 Excel';
      btn.title = '匯出目前顯示期間的 Apple to Apple（同店可比）趨勢（Excel）';
    } else if (chartStoreSite) {
      btn.textContent = '匯出全公司 Excel';
      btn.title = '店舖走勢暫未支援匯出；此按鈕仍然匯出全公司趨勢';
    } else {
      btn.textContent = '匯出趨勢 Excel';
      btn.title = '匯出目前顯示期間的佔比與 RF 趨勢（Excel）';
    }
  }

  /** 「放大波動」開關的視覺狀態（aria-pressed 同時控制藍底，不用另加 class） */
  function syncZoomToggle() {
    const btn = $('btn_stk_zoom_y');
    if (btn) btn.setAttribute('aria-pressed', String(trendZoomY));
  }

  /* ==================== 圖表放大／匯出（PDF／SVG／JPG／PNG） ==================== */

  function mountChartExports() {
    const cx = globalThis.ChartExport;
    const cz = globalThis.ChartZoom;

    if (cz) {
      cz.mount('stk_share_export', {
        target: () => $('stk_group_dashboard'),
        dialogLabel: '當月 MTD 不良 SKU 佔比排名',
      });
      cz.mount('stk_trend_export', {
        target: () => $('stk_trend_card') || $('stk_chart')?.closest('.card'),
        dialogLabel: '核心指標趨勢',
      });
      cz.mount('stk_bubble_export', {
        target: () => $('stk_diag_bubble_card'),
        dialogLabel: '店舖存貨效率四象限氣泡圖',
      });
      cz.mount('stk_health_export', {
        target: () => $('stk_diag_health_card'),
        dialogLabel: '存貨 3 層健康結構堆疊圖',
      });
    }

    if (!cx) return;

    cx.mount('stk_share_export', {
      target: () => $('stk_share_body'),
      title: () => ($('stk_mtd_title')?.textContent || '當月 MTD 不良 SKU 佔比排名').trim(),
      subtitle: () => {
        const metric = groupMetric === 'sku'
          ? '不良 SKU ÷ SKU Carry'
          : groupMetric === 'd_item'
            ? 'D item 佔比'
            : '不良存貨值 ÷ 存貨值';
        const scope = ($('stk_share_note')?.textContent || '').replace(/ · 左右滑動$/, '').trim();
        return [mtdWeekDate, metric, scope].filter(Boolean).join(' · ');
      },
      filename: () => `NDRF_店舖佔比_${mtdWeekDate || 'MTD'}_${groupMetric === 'sku' ? 'SKU' : groupMetric === 'd_item' ? 'D_item' : '存貨值'}`,
    });

    cx.mount('stk_trend_export', {
      target: () => $('stk_chart'),
      title: () => currentTrendDef().title,
      subtitle: () => {
        if (isSameStoreMode()) {
          const sameSeries = Array.isArray(chartStoreView?.series) ? chartStoreView.series : [];
          const cnt = sameSeries[0]?.store_count;
          return `Apple to Apple 同店可比${cnt ? `（${cnt} 間）` : ''} · 最近 ${chartMonths} 個月`;
        }
        return `${chartStoreSite ? chartStoreLabel(chartStoreSite) : '全公司（加權）'} · 最近 ${chartMonths} 個月`;
      },
      filename: () => `NDRF_${currentTrendDef().fileTag}_${isSameStoreMode() ? 'AppleToApple' : (chartStoreSite || '全公司')}`,
      dataTable: true,
    });

    cx.mount('stk_bubble_export', {
      target: () => $('stk_bubble_wrap'),
      title: () => (diagBubbleMode === 'om' ? 'OM 存貨效率四象限氣泡圖（Turnday × 不良存貨佔比）' : '店舖存貨效率四象限氣泡圖（Turnday × 不良存貨佔比）'),
      subtitle: () => {
        const modeLbl = diagBubbleMode === 'om' ? '按 OM 加權' : diagBubbleMode === 'top_best' ? 'Top 10 最差 + Best 10 最佳' : '全部店舖';
        return [mtdWeekDate, modeLbl, diagBubbleOm ? `OM ${diagBubbleOm}` : ''].filter(Boolean).join(' · ');
      },
      filename: () => `NDRF_存貨效率四象限_${mtdWeekDate || 'MTD'}_${diagBubbleMode}`,
    });

    cx.mount('stk_health_export', {
      target: () => $('stk_health_wrap'),
      title: () => '存貨 3 層健康結構堆疊圖',
      subtitle: () => {
        const dimLbl = diagHealthDim === 'nature' ? '按 Shop Nature' : diagHealthDim === 'store' ? 'Top 12 異常店' : '按 OM';
        const modeLbl = diagHealthMode === 'pct' ? '佔比 %' : '金額 $M';
        return [mtdWeekDate, dimLbl, modeLbl].filter(Boolean).join(' · ');
      },
      filename: () => `NDRF_存貨健康結構_${mtdWeekDate || 'MTD'}_${diagHealthDim}`,
    });
  }

  async function loadChartStoreOptions() {
    const sel = $('stk_chart_store');
    if (!sel || chartStoreOptionsLoaded) return;
    chartStoreOptionsLoaded = true;
    try {
      const data = (await aFetch('/api/admin/stores')) || {};
      const stores = (Array.isArray(data.stores) ? data.stores : [])
        .filter((store) => store && store.site_code)
        .slice()
        .sort((a, b) => String(a.site_code).localeCompare(String(b.site_code)));
      const current = sel.value;
      sel.innerHTML = '<option value="">全公司（加權）</option>'
        + `<option value="${SAME_STORE_VALUE}">Apple to Apple（同店可比）</option>`
        + stores.map((store) => {
          const label = `${store.site_code}${store.shop ? ` — ${store.shop}` : ''}`;
          return `<option value="${escAttr(store.site_code)}">${esc(label)}</option>`;
        }).join('');
      sel.value = current === SAME_STORE_VALUE || stores.some((store) => store.site_code === current) ? current : '';
    } catch {
      chartStoreOptionsLoaded = false;
    }
  }

  async function loadChartStoreView(site) {
    const next = String(site || '');
    chartStoreSite = next;
    chartStoreView = null;
    const seq = ++chartStoreRequestSeq;
    const note = $('stk_chart_note');
    if (!next) {
      renderChart(summaryCache, normalizedSeries(summaryCache));
      return;
    }
    if (next === SAME_STORE_VALUE) {
      if (note) note.textContent = '載入同店可比（Apple to Apple）走勢…';
      try {
        const baseSeries = normalizedSeries(summaryCache);
        const allDates = baseSeries
          .map((row) => String(row.report_date || '').slice(0, 10))
          .filter(Boolean)
          .sort();
        const latestDate = allDates.length ? allDates[allDates.length - 1] : '';
        const cutoff = latestDate ? monthsBefore(latestDate, chartMonths) : '';
        const qs = new URLSearchParams({ same_store: '1' });
        if (cutoff) qs.set('from', cutoff);
        if (latestDate) qs.set('to', latestDate);
        const data = (await aFetch(`/api/admin/stock/summary?${qs.toString()}`)) || {};
        if (seq !== chartStoreRequestSeq || chartStoreSite !== next) return;
        chartStoreView = data;
        renderChart(summaryCache, normalizedSeries(summaryCache));
      } catch (err) {
        if (seq !== chartStoreRequestSeq || chartStoreSite !== next) return;
        renderChart(summaryCache, normalizedSeries(summaryCache));
        setResult('stk_chart_error', 'error', `未能載入同店可比走勢：${err.message}`);
      }
      return;
    }
    if (note) note.textContent = '載入店舖走勢…';
    try {
      const data = (await aFetch(`/api/admin/stock/stores/${encodeURIComponent(next)}/summary`)) || {};
      if (seq !== chartStoreRequestSeq || chartStoreSite !== next) return;
      chartStoreView = data;
      renderChart(summaryCache, normalizedSeries(summaryCache));
    } catch (err) {
      if (seq !== chartStoreRequestSeq || chartStoreSite !== next) return;
      renderChart(summaryCache, normalizedSeries(summaryCache));
      setResult('stk_chart_error', 'error', `未能載入 ${next} 的走勢：${err.message}`);
    }
  }

  function renderChart(data, series) {
    if (isSameStoreMode()) {
      renderSameStoreChart(data, series);
      return;
    }
    if (chartStoreSite) {
      renderStoreChart(data, series);
      return;
    }
    renderCompanyChart(data, series);
  }

  function renderSameStoreChart(data, series) {
    const el = $('stk_chart');
    const legend = $('stk_legend');
    const chartNote = $('stk_chart_note');
    const titleEl = $('stk_trend_title');
    if (!el) return;
    setResult('stk_chart_error', 'info', '');
    if (chartNote) chartNote.textContent = '';

    const def = currentTrendDef();
    const isRatio = def.isRatio;
    const formatVal = def.tipFormat;
    if (titleEl) titleEl.textContent = def.title;
    const zoomBtn = $('btn_stk_zoom_y');
    if (zoomBtn) zoomBtn.hidden = !isRatio;

    const sameSeries = chartStoreView && Array.isArray(chartStoreView.series)
      ? chartStoreView.series
      : [];
    const sameStoreCount = sameSeries.length ? (num(sameSeries[0].store_count) ?? 0) : 0;

    const companyAll = Array.isArray(series) ? series : [];
    const companyDates = companyAll
      .map((row) => String(row.report_date || '').slice(0, 10))
      .filter(Boolean)
      .sort();
    const latestDate = companyDates.length
      ? companyDates[companyDates.length - 1]
      : (sameSeries.length ? String(sameSeries[sameSeries.length - 1].report_date || '').slice(0, 10) : '');
    const cutoff = latestDate ? monthsBefore(latestDate, chartMonths) : '';
    const visibleCompany = cutoff
      ? companyAll.filter((row) => String(row.report_date || '').slice(0, 10) >= cutoff)
      : companyAll;
    const yearCutoff = chartMonths > 12 ? monthsBefore(latestDate, 12) : '';

    const chartApi = globalThis.ChartLite;
    const showLabel = chartApi?.weeklyLabelVisibility?.(sameSeries) || (() => true);
    const filteredSame = sameSeries.filter(def.filterRow);
    const points = filteredSame.map((row) => ({
      date: row.report_date,
      value: def.companyPick(row),
      tip: def.companyTip ? def.companyTip(row) : '',
      ...(def.showShopTop ? { showLabel: showLabel(row) } : {}),
    }));
    const hasYearPart = !!yearCutoff
      && points.some((row) => String(row.date || '').slice(0, 10) < yearCutoff);
    const usable = points.filter((p) => p.value !== null);

    if (!usable.length) {
      if (chartApi) chartApi.clear(el); else el.innerHTML = '';
      if (legend) legend.innerHTML = '';
      el.innerHTML = `<div class="ct-empty">${sameStoreCount === 0
        ? `最近 ${chartMonths} 個月內沒有在每一期均出現的固定店舖，無法建立 Apple to Apple 同店走勢。`
        : def.emptyText}</div>`;
      updateChartExportState();
      return;
    }

    if (usable.length === 1) {
      if (chartApi) chartApi.clear(el); else el.innerHTML = '';
      const sameLabel = `Apple to Apple 同店（${sameStoreCount} 間）`;
      if (legend) legend.innerHTML = `<span class="stk-legend-item"><i style="background:${def.color}"></i>${esc(sameLabel)}</span>`;
      el.innerHTML = `<div class="ct-empty">目前只有 1 期 ${esc(sameLabel)} ${def.name} 資料（${esc(String(usable[0].date).slice(0, 10))} ${formatVal(usable[0].value)}），上載下一期後會顯示走勢。</div>`;
      updateChartExportState();
      return;
    }

    const companyPoints = isRatio
      ? visibleCompany.filter(def.filterRow).map((row) => ({
        date: row.report_date,
        value: def.companyPick(row),
        tip: def.companyTip ? def.companyTip(row) : '',
      }))
      : [];
    const companyUsable = companyPoints.filter((p) => p.value !== null);
    const yRange = isRatio
      ? trendYRange([...usable, ...companyUsable].map((p) => p.value))
      : {};

    const sameLabel = hasYearPart
      ? `最近 12 個月（同店 ${sameStoreCount} 間）`
      : `Apple to Apple 同店（${sameStoreCount} 間）`;

    if (legend) {
      legend.innerHTML = `<span class="stk-legend-item"><i style="background:${def.color}"></i>${esc(sameLabel)}</span>`
        + (hasYearPart ? `<span class="stk-legend-item"><i style="background:${def.beforeColor}"></i>12 個月前（去年）</span>` : '')
        + (isRatio && companyUsable.length ? `<span class="stk-legend-item"><i class="stk-legend-dash" style="border-color:${COLOR_REF}"></i>全公司（加權）</span>` : '')
        + (def.showShopTop ? '<span class="stk-legend-item stk-legend-note">圖頂數字＝店舖數</span>' : '');
    }

    if (!chartApi) {
      el.innerHTML = '<div class="ct-empty">圖表元件未載入（/js/chart-lite.js），請重新整理頁面。</div>';
      updateChartExportState();
      return;
    }

    const chartSeries = [{
      key: `${def.key}_same`,
      label: sameLabel,
      color: def.color,
      splitDate: hasYearPart ? yearCutoff : '',
      colorBefore: def.beforeColor,
      points,
    }];
    if (isRatio && companyUsable.length) {
      chartSeries.push({
        key: 'company_ref',
        label: '全公司（加權）',
        color: COLOR_REF,
        dashed: true,
        points: companyPoints,
      });
    }

    const lastVal = usable[usable.length - 1].value;
    chartApi.renderLine(el, {
      series: chartSeries,
      height: def.showShopTop ? 250 : 230,
      emptyText: `暫無${def.name}數據`,
      yFormat: def.yFormat,
      tipFormat: def.tipFormat,
      ...(def.showShopTop ? {
        valueLabels: true,
        labelSeries: [0],
        labelSpacing: isRatio ? 44 : 52,
        labelFormat: def.labelFormat,
        topLabels: {
          label: '店舖數',
          color: '#1f2937',
          fontSize: 10,
          spacing: 30,
          format: (v) => fmtInt(v),
          points: trendShopTopPoints(filteredSame),
        },
      } : {}),
      ariaLabel: `Apple to Apple 同店（${sameStoreCount} 間）${def.name}趨勢，共 ${usable.length} 期，最新 ${formatVal(lastVal)}`,
      ...yRange,
    });

    const gaps = points.length - usable.length;
    if (chartNote) {
      const parts = [
        `Apple to Apple（同店可比）：只計最近 ${chartMonths} 個月內每一期均有資料的固定 ${sameStoreCount} 間店舖，排除新開店或個別期數缺報的影響。`,
      ];
      if (yRange.yMin > 0) parts.push(`Y 軸由 ${fmtRatio(yRange.yMin)} 起（放大波動，不是 0 起點）。`);
      if (gaps) parts.push(`有 ${gaps} 期缺值（或存貨值為 0），該期斷線，不會當成 0。`);
      else if (isRatio && companyUsable.length) parts.push('虛線為全公司（加權）作對照；點或懸停圖表可看該期數值。');
      else parts.push('點或懸停圖表可看該期數值。');
      if (def.key === 'ovs_carry') {
        parts.push('分子 = No. of Overstock SKU (P90D 0 Sales)，分母 = No. of SKU Carry（RF + ND with Stock）；RF 轉 ND 而貨未清走時比率不變。');
      } else if (def.key === 'rf_count') {
        parts.push('RF = 自動補貨 SKU 數（參考指標，本身不代表好壞）。');
      }
      chartNote.textContent = parts.join(' ');
    }
    updateChartExportState();
  }

  function renderStoreChart(data, series) {
    const el = $('stk_chart');
    const legend = $('stk_legend');
    const chartNote = $('stk_chart_note');
    const titleEl = $('stk_trend_title');
    if (!el) return;
    setResult('stk_chart_error', 'info', '');
    if (chartNote) chartNote.textContent = '';

    const def = currentTrendDef();
    const isRatio = def.isRatio;
    const formatVal = def.tipFormat;
    if (titleEl) titleEl.textContent = def.title;
    const zoomBtn = $('btn_stk_zoom_y');
    if (zoomBtn) zoomBtn.hidden = !isRatio;

    const store = chartStoreView;
    const storeRows = store && Array.isArray(store.series) ? store.series : [];
    const companyRows = store && Array.isArray(store.company_series) && store.company_series.length
      ? store.company_series
      : series;

    const allDates = [...storeRows, ...companyRows]
      .map((row) => String(row.report_date || '').slice(0, 10))
      .filter(Boolean)
      .sort();
    const latestDate = allDates.length ? allDates[allDates.length - 1] : '';
    const cutoff = latestDate ? monthsBefore(latestDate, chartMonths) : '';
    const visibleStore = cutoff
      ? storeRows.filter((row) => String(row.report_date || '').slice(0, 10) >= cutoff)
      : storeRows;
    const visibleCompany = cutoff
      ? companyRows.filter((row) => String(row.report_date || '').slice(0, 10) >= cutoff)
      : companyRows;

    const chartApi = globalThis.ChartLite;
    const showLabel = chartApi?.weeklyLabelVisibility?.([...visibleStore, ...visibleCompany]) || (() => true);
    const storePoints = (def.key === 'd_item' ? visibleStore.filter((row) => num(row.d_item_ratio) !== null) : visibleStore)
      .map((row) => ({
        date: row.report_date,
        value: def.storePick(row),
        tip: def.storeTip ? def.storeTip(row) : '',
        ...(def.showShopTop ? { showLabel: showLabel(row) } : {}),
      }));
    const companyPoints = (def.key === 'd_item' ? visibleCompany.filter((row) => num(row.d_item_ratio) !== null) : visibleCompany)
      .map((row) => ({
        date: row.report_date,
        value: def.companyPick(row),
        tip: def.companyTip ? def.companyTip(row) : '',
        ...(def.showShopTop ? { showLabel: showLabel(row) } : {}),
      }));
    const storeUsable = storePoints.filter((point) => point.value !== null);
    const companyUsable = companyPoints.filter((point) => point.value !== null);
    const yRange = isRatio ? trendYRange([...storeUsable, ...companyUsable].map((point) => point.value)) : {};
    const yearCutoff = chartMonths > 12 ? monthsBefore(latestDate, 12) : '';
    const hasYearPart = !!yearCutoff
      && storePoints.some((point) => String(point.date || '').slice(0, 10) < yearCutoff);
    const storeLabel = chartStoreLabel(chartStoreSite) || chartStoreSite || '所選店舖';
    const companyLabel = isRatio ? '全公司平均（加權）' : '全公司合計';

    if (!storeUsable.length && !companyUsable.length) {
      if (chartApi) chartApi.clear(el); else el.innerHTML = '';
      if (legend) legend.innerHTML = '';
      el.innerHTML = `<div class="ct-empty">${def.key === 'd_item'
        ? '所選期間尚未上載 D item Value 報表。'
        : `${esc(chartStoreSite)} 在所選期間沒有${def.name}數據。`}</div>`;
      updateChartExportState();
      return;
    }

    if (legend) {
      const parts = [];
      if (storeUsable.length) {
        parts.push(`<span class="stk-legend-item"><i style="background:${def.color}"></i>${esc(storeLabel)}</span>`);
      }
      if (hasYearPart && storeUsable.length) {
        parts.push(`<span class="stk-legend-item"><i style="background:${def.beforeColor}"></i>12 個月前（去年）</span>`);
      }
      if (companyUsable.length) {
        parts.push(`<span class="stk-legend-item"><i class="stk-legend-dash" style="border-color:${COLOR_REF}"></i>${esc(companyLabel)}</span>`);
      }
      legend.innerHTML = parts.join('');
    }

    if (!chartApi) {
      el.innerHTML = '<div class="ct-empty">圖表元件未載入（/js/chart-lite.js），請重新整理頁面。</div>';
      updateChartExportState();
      return;
    }

    const chartSeries = [];
    if (storeUsable.length) {
      chartSeries.push({
        key: 'store',
        label: storeLabel,
        color: def.color,
        splitDate: hasYearPart ? yearCutoff : '',
        colorBefore: def.beforeColor,
        points: storePoints,
      });
    }
    if (companyUsable.length) {
      chartSeries.push({
        key: 'company',
        label: companyLabel,
        color: COLOR_REF,
        dashed: true,
        ...(!isRatio ? { axis: 'right' } : {}),
        points: companyPoints,
      });
    }

    chartApi.renderLine(el, {
      series: chartSeries,
      height: def.showShopTop ? 250 : 230,
      emptyText: `暫無${def.name}數據`,
      yFormat: def.yFormat,
      tipFormat: def.tipFormat,
      ...(def.showShopTop ? {
        valueLabels: true,
        labelSeries: [0],
        labelSpacing: isRatio ? 44 : 52,
        labelFormat: def.labelFormat,
      } : {}),
      ...(!isRatio ? { y2Format: def.yFormat, yColor: def.color, y2Color: COLOR_REF } : {}),
      ariaLabel: `${storeLabel} 與全公司${def.name}趨勢`,
      ...yRange,
    });

    const gaps = storePoints.length - storeUsable.length;
    const notes = [];
    if (!storeUsable.length) {
      notes.push('此店在所選期間沒有有效數據，圖中只顯示全公司對照線。');
    } else if (gaps) {
      notes.push(`此店有 ${gaps} 期缺值（或存貨值為 0），該期斷線，不會當成 0。`);
    }
    if (yRange.yMin > 0) {
      notes.push(`Y 軸由 ${fmtRatio(yRange.yMin)} 起（放大波動，不是 0 起點）。`);
    }
    if (!isRatio) {
      notes.push('左軸＝所選店舖、右軸＝全公司合計；兩軸各自縮放，只宜比較走向。');
    } else {
      notes.push('點或懸停圖表可看該期數值；虛線為全公司加權平均。');
    }
    if (chartNote) chartNote.textContent = notes.join(' ');
    updateChartExportState();
  }

  /* ==================== S27 風格診斷圖：四象限氣泡圖 + 3 層存貨健康結構 ==================== */

  let diagTipEl = null;

  function ensureDiagTip() {
    if (diagTipEl && document.body.contains(diagTipEl)) return diagTipEl;
    const el = document.createElement('div');
    el.className = 'stk-diag-tip';
    el.hidden = true;
    document.body.appendChild(el);
    diagTipEl = el;
    return el;
  }

  function showDiagTip(evt, html) {
    const tip = ensureDiagTip();
    tip.innerHTML = html;
    tip.hidden = false;
    const pad = 14;
    const rect = tip.getBoundingClientRect();
    let x = evt.clientX + pad;
    let y = evt.clientY + pad;
    if (x + rect.width > window.innerWidth - 10) x = evt.clientX - rect.width - pad;
    if (y + rect.height > window.innerHeight - 10) y = evt.clientY - rect.height - pad;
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
    if (abs >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
    if (abs >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
    return `$${Math.round(n).toLocaleString('en-US')}`;
  }

  function syncBubbleOmOptions(rows) {
    const sel = $('stk_bubble_om');
    if (!sel) return;
    const oms = [...new Set(rows.map((row) => String(row.om || '').trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'en'));
    if (!oms.includes(diagBubbleOm)) diagBubbleOm = '';
    const signature = oms.join('\u0000');
    if (sel.dataset.signature !== signature) {
      sel.innerHTML = '<option value="">全部 OM</option>'
        + oms.map((om) => `<option value="${escAttr(om)}">${esc(om)}</option>`).join('');
      sel.dataset.signature = signature;
    }
    sel.value = diagBubbleOm;
  }

  async function jumpToStoreDetail(siteCode, reportDate) {
    const date = String(reportDate || mtdWeekDate || '').slice(0, 10);
    const site = String(siteCode || '');
    if (!site) return;
    if (date && date !== selectedWeek) {
      selectedWeek = date;
      await loadWeek(date);
    }
    openWeekDetail();
    const q = $('stk_q');
    if (q) q.value = site;
    weekPage = 1;
    renderWeekRows();
    const label = $('stk_week_label');
    if (label && label.scrollIntoView) label.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  const BUBBLE_NATURE_COLORS = {
    local: { label: '民生區', color: '#0f5c9c' },
    mix: { label: '混合區', color: '#d97706' },
    tourist: { label: '遊客區', color: '#0f766e' },
    other: { label: '其他', color: '#64748b' },
  };

  function bubbleNatureMeta(value) {
    const key = natureGroupKey(value);
    return BUBBLE_NATURE_COLORS[key] || BUBBLE_NATURE_COLORS.other;
  }

  function syncBubbleControls(allRows) {
    syncBubbleOmOptions(allRows);
    const omSel = $('stk_bubble_om');
    if (omSel) omSel.hidden = diagBubbleMode === 'om';
    const modeEl = $('stk_bubble_mode');
    if (modeEl) {
      modeEl.querySelectorAll('[data-stk-bubble-mode]').forEach((b) => {
        const active = b.dataset.stkBubbleMode === diagBubbleMode;
        b.setAttribute('aria-pressed', String(active));
        b.classList.toggle('is-active', active);
      });
    }
  }

  /**
   * S27 同款雙因子氣泡圖：X = Shop Turnday (90D COGS)，Y = 不良存貨佔比 %，氣泡大小 = SOH
   * 支援三種模式：'om'（預設，每位 OM 一點，最簡潔）| 'top_best'（最差 Top 10 + 最佳 Best 10）| 'all'（全部店舖）
   */
  function renderDiagBubble() {
    const wrap = $('stk_bubble_wrap');
    const legend = $('stk_bubble_legend');
    const noteEl = $('stk_bubble_note');
    if (!wrap) return;
    const allRows = Array.isArray(mtdWeekRows) ? mtdWeekRows : [];
    syncBubbleControls(allRows);

    if (!mtdWeekDate || !allRows.length) {
      wrap.innerHTML = '<div class="text-secondary small text-center py-4">上載存貨報表後會顯示存貨效率四象限氣泡圖。</div>';
      if (legend) legend.innerHTML = '';
      return;
    }

    const validStores = allRows
      .map((row) => {
        const soh = num(row.shop_stock_value);
        const ratio = num(row.ratio);
        const turnday = num(row.shop_turnday);
        const dailyCogs = num(row.p90d_daily_cogs);
        if (soh === null || soh <= 0 || ratio === null || turnday === null || turnday <= 0) return null;
        return {
          site: String(row.site_code || ''),
          shop: shopLabel(row),
          om: String(row.om || '').trim() || '未設定 OM',
          rawOm: String(row.om || '').trim(),
          natureKey: natureGroupKey(row.shop_nature),
          natureMeta: bubbleNatureMeta(row.shop_nature),
          soh,
          excess0: num(row.deadstock_value) ?? 0,
          excessOver2: num(row.excess_value_over2) ?? 0,
          ratioPct: ratio * 100,
          turnday,
          dailyCogs: dailyCogs !== null && dailyCogs > 0 ? dailyCogs : soh / turnday,
          isNew: Boolean(row.is_new),
        };
      })
      .filter(Boolean);

    if (!validStores.length) {
      wrap.innerHTML = '<div class="text-secondary small text-center py-4">此期暫無有效的 Shop Turnday 與不良存貨佔比數據。</div>';
      if (legend) legend.innerHTML = '';
      return;
    }

    const isOmMode = diagBubbleMode === 'om';
    const isTopBestMode = diagBubbleMode === 'top_best';

    // 基準線：OM 模式永遠用全公司；店舖模式用所選範圍（全公司或該 OM）
    const benchPool = !isOmMode && diagBubbleOm
      ? validStores.filter((d) => d.rawOm === diagBubbleOm)
      : validStores;
    if (!benchPool.length) {
      wrap.innerHTML = '<div class="text-secondary small text-center py-4">所選 OM 暫無有效的 Shop Turnday 與不良存貨佔比數據。</div>';
      if (legend) legend.innerHTML = '';
      return;
    }

    const totalSoh = benchPool.reduce((s, d) => s + d.soh, 0);
    const totalExcess0 = benchPool.reduce((s, d) => s + d.excess0, 0);
    const totalDailyCogs = benchPool.reduce((s, d) => s + d.dailyCogs, 0);
    const benchRatioPct = totalSoh > 0 ? (totalExcess0 / totalSoh) * 100 : 10;
    const benchTurnday = totalDailyCogs > 0 ? totalSoh / totalDailyCogs : 90;

    let items = [];
    if (isOmMode) {
      const omMap = new Map();
      for (const s of validStores) {
        let g = omMap.get(s.om);
        if (!g) {
          g = {
            kind: 'om',
            id: s.om,
            label: s.om,
            rawOm: s.rawOm,
            stores: 0,
            soh: 0,
            excess0: 0,
            excessOver2: 0,
            dailyCogs: 0,
          };
          omMap.set(s.om, g);
        }
        g.stores += 1;
        g.soh += s.soh;
        g.excess0 += s.excess0;
        g.excessOver2 += s.excessOver2;
        g.dailyCogs += s.dailyCogs;
      }
      items = [...omMap.values()]
        .map((g) => ({
          ...g,
          ratioPct: g.soh > 0 ? (g.excess0 / g.soh) * 100 : 0,
          turnday: g.dailyCogs > 0 ? g.soh / g.dailyCogs : 0,
        }))
        .map((g) => ({
          ...g,
          color: (g.turnday >= benchTurnday && g.ratioPct >= benchRatioPct)
            ? '#b42318'
            : (g.turnday < benchTurnday && g.ratioPct < benchRatioPct)
              ? '#1e8449'
              : '#0f5c9c',
        }))
        .sort((a, b) => b.soh - a.soh);
    } else if (isTopBestMode) {
      const comparable = benchPool.filter((d) => !d.isNew);
      const source = comparable.length >= 4 ? comparable : benchPool;
      const byRatioDesc = source.slice().sort((a, b) => b.ratioPct - a.ratioPct || b.turnday - a.turnday);
      const worst = byRatioDesc.slice(0, 10);
      const worstSites = new Set(worst.map((d) => d.site));
      const best = source
        .filter((d) => !worstSites.has(d.site))
        .sort((a, b) => a.ratioPct - b.ratioPct || a.turnday - b.turnday)
        .slice(0, 10);
      items = [
        ...worst.map((d) => ({ ...d, kind: 'store', id: d.site, label: d.site, tier: 'worst', color: '#b42318' })),
        ...best.map((d) => ({ ...d, kind: 'store', id: d.site, label: d.site, tier: 'best', color: '#1e8449' })),
      ].sort((a, b) => b.soh - a.soh);
    } else {
      items = benchPool
        .map((d) => ({ ...d, kind: 'store', id: d.site, label: d.site, color: d.natureMeta.color }))
        .sort((a, b) => b.soh - a.soh);
    }

    // 離群保護：若極端點 Turnday / 佔比超過 P95 × 2.2，截斷軸線避免正常氣泡被擠扁
    const sortedTd = items.map((d) => d.turnday).sort((a, b) => a - b);
    const p95Td = sortedTd[Math.min(sortedTd.length - 1, Math.floor(sortedTd.length * 0.95))];
    const maxTdRaw = sortedTd[sortedTd.length - 1];
    const xMaxRaw = !isOmMode && maxTdRaw > p95Td * 2.2
      ? Math.max(p95Td * 1.25, benchTurnday * 1.4)
      : maxTdRaw * 1.14;
    const xMax = Math.max(60, Math.ceil(xMaxRaw / 20) * 20);
    const xMin = 0;

    const sortedR = items.map((d) => d.ratioPct).sort((a, b) => a - b);
    const p95R = sortedR[Math.min(sortedR.length - 1, Math.floor(sortedR.length * 0.95))];
    const maxRRaw = sortedR[sortedR.length - 1];
    const yMaxRaw = !isOmMode && maxRRaw > p95R * 2.2
      ? Math.max(p95R * 1.32, benchRatioPct * 1.5)
      : maxRRaw * 1.32;
    const yMax = Math.max(15, Math.ceil(yMaxRaw / 5) * 5);
    const yMin = 0;

    const W = 560;
    const H = 315;
    const padL = 46;
    const padR = 20;
    const padT = 26;
    const padB = 42;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const sx = (v) => padL + (Math.min(xMax, Math.max(xMin, v)) - xMin) / (xMax - xMin) * plotW;
    const sy = (v) => padT + plotH - (Math.min(yMax, Math.max(yMin, v)) - yMin) / (yMax - yMin) * plotH;
    const maxSoh = Math.max(1, ...items.map((d) => d.soh));
    const sr = (v) => (isOmMode ? 8 + Math.sqrt(v / maxSoh) * 16 : 5.5 + Math.sqrt(v / maxSoh) * 13.5);

    const bx = sx(benchTurnday);
    const by = sy(benchRatioPct);

    let svg = `<svg class="stk-diag-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="存貨效率四象限氣泡圖">`;

    // 右上高風險象限 + 左下健康象限淡淡底色
    svg += `<rect x="${bx.toFixed(1)}" y="${padT}" width="${Math.max(0, W - padR - bx).toFixed(1)}" height="${Math.max(0, by - padT).toFixed(1)}" fill="#fef2f2" opacity="0.65" />`;
    svg += `<rect x="${padL}" y="${by.toFixed(1)}" width="${Math.max(0, bx - padL).toFixed(1)}" height="${Math.max(0, H - padB - by).toFixed(1)}" fill="#f0fdf4" opacity="0.65" />`;

    // 網格線
    for (let i = 0; i <= 4; i += 1) {
      const yv = yMin + ((yMax - yMin) * i) / 4;
      const y = sy(yv);
      svg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-width="1" />`;
      svg += `<text x="${padL - 7}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="10.5">${yv.toFixed(0)}%</text>`;
    }
    for (let i = 0; i <= 5; i += 1) {
      const xv = xMin + ((xMax - xMin) * i) / 5;
      const x = sx(xv);
      svg += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${H - padB}" stroke="#e2e8f0" stroke-width="1" />`;
      svg += `<text x="${x.toFixed(1)}" y="${H - padB + 15}" text-anchor="middle" fill="#64748b" font-size="10.5">${Math.round(xv)}日</text>`;
    }

    // 十字加權基準線（「基準 XX日」放於框頂外緣，避免與右上象限標題及氣泡標籤重疊）
    svg += `<line x1="${bx.toFixed(1)}" y1="${padT}" x2="${bx.toFixed(1)}" y2="${H - padB}" stroke="#475569" stroke-width="1.3" stroke-dasharray="4,4" opacity="0.75" />`;
    svg += `<line x1="${padL}" y1="${by.toFixed(1)}" x2="${W - padR}" y2="${by.toFixed(1)}" stroke="#475569" stroke-width="1.3" stroke-dasharray="4,4" opacity="0.75" />`;
    svg += `<text x="${bx.toFixed(1)}" y="${padT - 7}" text-anchor="middle" fill="#334155" font-size="10" font-weight="700">基準 ${Math.round(benchTurnday)}日</text>`;
    svg += `<text x="${W - padR - 4}" y="${Math.max(padT + 26, by - 5).toFixed(1)}" text-anchor="end" fill="#334155" font-size="10" font-weight="700">基準 ${benchRatioPct.toFixed(1)}%</text>`;

    // 四象限角標
    svg += `<text x="${W - padR - 6}" y="${padT + 13}" text-anchor="end" fill="#b42318" font-size="9.5" font-weight="600" opacity="0.78">慢週轉＋高死貨（優先清貨）</text>`;
    svg += `<text x="${padL + 6}" y="${padT + 13}" text-anchor="start" fill="#b45309" font-size="9.5" font-weight="600" opacity="0.78">快週轉＋高死貨（清尾貨）</text>`;
    svg += `<text x="${W - padR - 6}" y="${H - padB - 6}" text-anchor="end" fill="#b45309" font-size="9.5" font-weight="600" opacity="0.78">慢週轉＋低死貨（存貨過多）</text>`;
    svg += `<text x="${padL + 6}" y="${H - padB - 6}" text-anchor="start" fill="#15803d" font-size="9.5" font-weight="600" opacity="0.78">健康模範區</text>`;

    // 決定哪些氣泡顯示文字標籤：OM 與 Top/Best 模式全標（少量氣泡），全部店舖只標焦點 Top 6
    const labeledIds = new Set();
    if (isOmMode || isTopBestMode || items.length <= 22) {
      items.forEach((d) => labeledIds.add(d.id));
    } else {
      items
        .filter((d) => d.turnday >= benchTurnday && d.ratioPct >= benchRatioPct)
        .sort((a, b) => b.excess0 - a.excess0)
        .slice(0, 5)
        .forEach((d) => labeledIds.add(d.id));
      items.slice(0, 3).forEach((d) => labeledIds.add(d.id));
    }

    // 第一層：先畫所有氣泡圓圈，避免後畫的圓圈蓋住先畫的文字
    items.forEach((d, idx) => {
      const cx = sx(d.turnday);
      const cy = sy(d.ratioPct);
      const r = sr(d.soh);
      const clamped = d.turnday > xMax || d.ratioPct > yMax;
      svg += `<g class="stk-diag-hit" data-stk-bubble-idx="${idx}">`;
      svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${d.color}" fill-opacity="0.24" stroke="${d.color}" stroke-width="${clamped ? '2' : '1.7'}"${clamped ? ' stroke-dasharray="3,2"' : ''} />`;
      svg += '</g>';
    });

    // 第二層：畫文字標籤（自動避讓：若上方與已放置標籤距離太近，改放圓圈下方）
    const placedLabels = [];
    items
      .map((d, idx) => ({ d, idx, cx: sx(d.turnday), cy: sy(d.ratioPct), r: sr(d.soh) }))
      .filter((p) => labeledIds.has(p.d.id))
      .sort((a, b) => a.cy - b.cy)
      .forEach((p) => {
        const aboveY = Math.max(padT + 14, p.cy - p.r - 4);
        const belowY = Math.min(H - padB - 4, p.cy + p.r + 11);
        const collides = (lx, ly) => placedLabels.some((o) => Math.abs(o.x - lx) < 46 && Math.abs(o.y - ly) < 13);
        let ly = aboveY;
        if (collides(p.cx, aboveY) && !collides(p.cx, belowY)) {
          ly = belowY;
        }
        placedLabels.push({ x: p.cx, y: ly });
        svg += `<text x="${p.cx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" fill="#0f172a" font-size="${isOmMode ? '10.5' : '9.5'}" font-weight="700" paint-order="stroke" stroke="#ffffff" stroke-width="3.2" stroke-linejoin="round" style="pointer-events:none">${esc(p.d.label)}</text>`;
      });

    svg += `<text x="${(padL + plotW / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="#475569" font-size="11">Shop Turnday (90D COGS，週轉日數 · 愈左愈快)</text>`;
    svg += `<text x="12" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" fill="#475569" font-size="11" transform="rotate(-90 12 ${(padT + plotH / 2).toFixed(1)})">不良存貨佔比 (%)</text>`;
    svg += '</svg>';

    wrap.innerHTML = svg;
    if (legend) {
      const highRiskCount = items.filter((d) => d.turnday >= benchTurnday && d.ratioPct >= benchRatioPct).length;
      if (isOmMode) {
        legend.innerHTML = `<span class="stk-legend-item"><i style="background:#b42318"></i>高風險（慢週轉＋高死貨）</span>`
          + `<span class="stk-legend-item"><i style="background:#0f5c9c"></i>單邊偏高</span>`
          + `<span class="stk-legend-item"><i style="background:#1e8449"></i>健康模範</span>`
          + `<span class="stk-legend-item stk-legend-note">${items.length} 位 OM · 右上高風險 ${highRiskCount} 位</span>`;
      } else if (isTopBestMode) {
        const worstCnt = items.filter((d) => d.tier === 'worst').length;
        const bestCnt = items.filter((d) => d.tier === 'best').length;
        legend.innerHTML = `<span class="stk-legend-item"><i style="background:#b42318"></i>最差 Top ${worstCnt} 店</span>`
          + `<span class="stk-legend-item"><i style="background:#1e8449"></i>最佳 Best ${bestCnt} 店</span>`
          + `<span class="stk-legend-item stk-legend-note">共顯示 ${items.length} 店（已排除新店）</span>`;
      } else {
        legend.innerHTML = ['local', 'mix', 'tourist'].map((k) => {
          const m = BUBBLE_NATURE_COLORS[k];
          return `<span class="stk-legend-item"><i style="background:${m.color}"></i>${m.label}</span>`;
        }).join('')
          + `<span class="stk-legend-item stk-legend-note">${items.length} 店 · 右上高風險區 ${highRiskCount} 店</span>`;
      }
    }

    if (noteEl) {
      if (isOmMode) {
        noteEl.innerHTML = '目前以 <strong>OM 加權</strong>顯示（每位 OM 一顆氣泡，最簡潔）。虛線為全公司加權基準；<strong>按一下任何 OM 氣泡</strong>可直接查看該 OM 轄下店舖的 Top 10 / Best 10 分佈。';
      } else if (isTopBestMode) {
        noteEl.innerHTML = '目前僅顯示<strong>不良存貨佔比最差 Top 10</strong>（紅）與<strong>最佳 Best 10</strong>（綠）共最多 20 間店，方便首尾對比；按一下氣泡可直接跳到該店明細。';
      } else {
        noteEl.innerHTML = '虛線為加權基準。<strong>右上角</strong>為「慢週轉＋高死貨」優先清貨店；<strong>右下角</strong>屬存貨過多；<strong>左上角</strong>屬尾貨未清；<strong>左下角</strong>為健康模範店。按一下氣泡可直接跳到該店明細。';
      }
    }

    wrap.querySelectorAll('[data-stk-bubble-idx]').forEach((el) => {
      const d = items[Number(el.dataset.stkBubbleIdx)];
      el.addEventListener('mousemove', (e) => {
        const clampedNote = (d.turnday > xMax || d.ratioPct > yMax) ? ' <span style="color:#f59e0b">（超出軸線上限）</span>' : '';
        if (d.kind === 'om') {
          showDiagTip(
            e,
            `<div class="stk-tip-title">OM ${esc(d.label)}（${d.stores} 店）${clampedNote}</div>`
              + `<div>加權週轉日數（Turnday）：<strong>${Math.round(d.turnday)} 日</strong></div>`
              + `<div>加權不良存貨佔比：<strong>${d.ratioPct.toFixed(2)}%</strong>（${fmtCompactMoney(d.excess0)}）</div>`
              + `<div>過量慢銷（&gt;2×月銷）：<strong>${fmtCompactMoney(d.excessOver2)}</strong></div>`
              + `<div>轄下存貨合計（SOH）：<strong>${fmtCompactMoney(d.soh)}</strong></div>`
              + '<div class="stk-tip-hint">按一下查看此 OM 轄下店舖 →</div>',
          );
          return;
        }
        showDiagTip(
          e,
          `<div class="stk-tip-title">${esc(d.site)} ${esc(d.shop)}${clampedNote}</div>`
            + `<div>OM：${esc(d.om)} · ${esc(d.natureMeta.label)}</div>`
            + `<div>週轉日數（Turnday）：<strong>${Math.round(d.turnday)} 日</strong></div>`
            + `<div>不良存貨佔比（0銷售）：<strong>${d.ratioPct.toFixed(2)}%</strong>（${fmtCompactMoney(d.excess0)}）</div>`
            + `<div>過量慢銷（&gt;2×月銷）：<strong>${fmtCompactMoney(d.excessOver2)}</strong></div>`
            + `<div>全店存貨值（SOH）：<strong>${fmtCompactMoney(d.soh)}</strong></div>`
            + '<div class="stk-tip-hint">按一下查看該店明細 →</div>',
        );
      });
      el.addEventListener('mouseleave', hideDiagTip);
      el.addEventListener('click', () => {
        hideDiagTip();
        if (d.kind === 'om') {
          if (d.rawOm) {
            diagBubbleOm = d.rawOm;
            diagBubbleMode = 'top_best';
            renderDiagBubble();
          }
          return;
        }
        void jumpToStoreDetail(d.site, mtdWeekDate);
      });
    });
  }

  /**
   * S27 同款 3 層存貨健康結構堆疊圖：健康存貨 / 過量慢銷 (>2×月銷) / 90日0銷售
   */
  function renderDiagHealth() {
    const wrap = $('stk_health_wrap');
    const legend = $('stk_health_legend');
    if (!wrap) return;
    const allRows = Array.isArray(mtdWeekRows) ? mtdWeekRows : [];

    if (!mtdWeekDate || !allRows.length) {
      wrap.innerHTML = '<div class="text-secondary small text-center py-4">上載存貨報表後會顯示存貨 3 層健康結構堆疊圖。</div>';
      if (legend) legend.innerHTML = '';
      return;
    }

    const buildEntry = (key, label, actionType, actionValue) => ({
      key,
      label,
      actionType,
      actionValue,
      stores: 0,
      total: 0,
      healthy: 0,
      over2: 0,
      zero: 0,
    });

    const addRow = (entry, row) => {
      const soh = num(row.shop_stock_value);
      if (soh === null || soh <= 0) return;
      const zero = Math.max(0, num(row.deadstock_value) ?? 0);
      const over2 = Math.max(0, num(row.excess_value_over2) ?? 0);
      const healthy = Math.max(0, soh - zero - over2);
      const denom = Math.max(soh, zero + over2);
      entry.stores += 1;
      entry.total += denom;
      entry.healthy += healthy;
      entry.over2 += over2;
      entry.zero += zero;
    };

    let entries = [];
    if (diagHealthDim === 'nature') {
      const map = new Map();
      const labels = { local: '民生區', mix: '混合區', tourist: '遊客區' };
      for (const row of allRows) {
        const key = natureGroupKey(row.shop_nature);
        const label = labels[key] || (key === 'unassigned' ? '未填分區' : String(row.shop_nature || '').trim());
        if (!map.has(key)) map.set(key, buildEntry(key, label, 'nature', labels[key] ? key : ''));
        addRow(map.get(key), row);
      }
      entries = [...map.values()].filter((e) => e.total > 0);
    } else if (diagHealthDim === 'store') {
      entries = allRows
        .map((row) => {
          const entry = buildEntry(
            String(row.site_code || ''),
            `${row.site_code || ''} ${shortShop(shopLabel(row))}`.trim(),
            'store',
            String(row.site_code || ''),
          );
          addRow(entry, row);
          return entry;
        })
        .filter((e) => e.total > 0);
    } else {
      const map = new Map();
      for (const row of allRows) {
        const om = String(row.om || '').trim();
        const key = om || '\u0000unassigned';
        if (!map.has(key)) map.set(key, buildEntry(key, om || '未設定 OM', 'om', om));
        addRow(map.get(key), row);
      }
      entries = [...map.values()].filter((e) => e.total > 0);
    }

    const isPct = diagHealthMode === 'pct';
    entries.sort((a, b) => {
      if (isPct) {
        const pa = a.total > 0 ? (a.over2 + a.zero) / a.total : 0;
        const pb = b.total > 0 ? (b.over2 + b.zero) / b.total : 0;
        return pb - pa || b.total - a.total;
      }
      if (diagHealthDim === 'store') {
        return (b.over2 + b.zero) - (a.over2 + a.zero) || b.total - a.total;
      }
      return b.total - a.total;
    });
    if (diagHealthDim === 'store') entries = entries.slice(0, 12);

    if (!entries.length) {
      wrap.innerHTML = '<div class="text-secondary small text-center py-4">此期暫無有效存貨結構數據。</div>';
      if (legend) legend.innerHTML = '';
      return;
    }

    const W = 560;
    const rowH = 28;
    const padL = diagHealthDim === 'store' ? 128 : 96;
    const padR = 76;
    const padT = 10;
    const padB = 14;
    const H = padT + entries.length * rowH + padB;
    const plotW = W - padL - padR;
    const maxTot = Math.max(1, ...entries.map((r) => r.total));

    const segDefs = [
      { key: 'healthy', label: '健康存貨', color: '#1e8449' },
      { key: 'over2', label: '過量慢銷 (>2×月銷)', color: '#d97706' },
      { key: 'zero', label: '90日0銷售死貨', color: '#b42318' },
    ];

    let svg = `<svg class="stk-diag-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="存貨 3 層健康結構堆疊圖">`;

    entries.forEach((r, i) => {
      const y = padT + i * rowH + 5;
      const barH = 18;
      const denom = isPct ? r.total : maxTot;
      let x = padL;
      const labelTxt = r.label.length > 15 ? `${r.label.slice(0, 15)}…` : r.label;
      svg += `<g class="stk-diag-hit" data-stk-hl-idx="${i}">`;
      svg += `<text x="${padL - 8}" y="${y + 13}" text-anchor="end" fill="#1e293b" font-size="11" font-weight="600">${esc(labelTxt)}</text>`;
      segDefs.forEach((seg) => {
        const val = r[seg.key] || 0;
        if (val <= 0) return;
        const w = (val / denom) * plotW;
        svg += `<rect x="${x.toFixed(1)}" y="${y}" width="${Math.max(1.2, w).toFixed(1)}" height="${barH}" fill="${seg.color}" fill-opacity="0.86" />`;
        x += w;
      });
      const warnPct = r.total > 0 ? (((r.over2 + r.zero) / r.total) * 100) : 0;
      const endLbl = isPct ? `異常 ${warnPct.toFixed(1)}%` : fmtCompactMoney(r.total);
      svg += `<text x="${(x + 6).toFixed(1)}" y="${y + 13}" fill="${isPct && warnPct >= 30 ? '#b42318' : '#475569'}" font-size="10.5" font-weight="600">${esc(endLbl)}</text>`;
      svg += '</g>';
    });

    svg += '</svg>';
    wrap.innerHTML = svg;
    if (legend) {
      legend.innerHTML = segDefs
        .map((s) => `<span class="stk-legend-item"><i style="background:${s.color}"></i>${s.label}</span>`)
        .join('');
    }

    wrap.querySelectorAll('[data-stk-hl-idx]').forEach((el) => {
      const r = entries[Number(el.dataset.stkHlIdx)];
      const pct = (v) => (r.total > 0 ? `${((v / r.total) * 100).toFixed(1)}%` : '0%');
      const hint = r.actionType === 'store'
        ? '點擊查看該店明細 →'
        : r.actionType === 'om' && r.actionValue
          ? '點擊查看該 OM 轄下店舖佔比 →'
          : r.actionType === 'nature' && r.actionValue
            ? '點擊查看該分區店舖佔比 →'
            : '';
      el.addEventListener('mousemove', (e) => {
        showDiagTip(
          e,
          `<div class="stk-tip-title">${esc(r.label)}（${r.stores} 店 · 總存貨 ${fmtCompactMoney(r.total)}）</div>`
            + `<div>🟢 健康存貨：<strong>${fmtCompactMoney(r.healthy)}</strong> (${pct(r.healthy)})</div>`
            + `<div>🟠 過量慢銷 (&gt;2×月銷)：<strong>${fmtCompactMoney(r.over2)}</strong> (${pct(r.over2)})</div>`
            + `<div>🔴 90日0銷售死貨：<strong>${fmtCompactMoney(r.zero)}</strong> (${pct(r.zero)})</div>`
            + `<div>異常合計（過量＋0銷售）：<strong>${pct(r.over2 + r.zero)}</strong></div>`
            + (hint ? `<div class="stk-tip-hint">${hint}</div>` : ''),
        );
      });
      el.addEventListener('mouseleave', hideDiagTip);
      el.addEventListener('click', () => {
        hideDiagTip();
        if (r.actionType === 'store') {
          void jumpToStoreDetail(r.actionValue, mtdWeekDate);
        } else if (r.actionType === 'om' && r.actionValue) {
          shareOm = r.actionValue;
          mtdView = 'share';
          applyMtdView();
          renderMtdShare();
          $('stk_group_dashboard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else if (r.actionType === 'nature' && r.actionValue) {
          shareNature = r.actionValue;
          mtdView = 'share';
          applyMtdView();
          renderMtdShare();
          $('stk_group_dashboard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    });
  }

  function renderDiagnostics() {
    renderDiagBubble();
    renderDiagHealth();
  }

  /* ==================== 匯出（PPT 用） ==================== */

  /** 把趨勢圖目前顯示期間的數字匯出成 Excel（三個工作表：明細 / PPT 圖表用 / 匯出說明） */
  /**
   * 通用 Excel 下載：攞 blob → 觸發瀏覽器存檔。
   * 按鈕會暫時變「匯出中…」並停用；成功／失敗訊息顯示喺 resultBox。
   */
  async function downloadExcel(url, fallbackName, btnId, boxId, okMessage) {
    const btn = $(btnId);
    const box = $(boxId);
    const label = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '匯出中…'; }
    if (box) box.innerHTML = '';
    try {
      const res = await fetch(url, {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error((data && data.error) || `匯出失敗 (${res.status})`);
      }
      const blob = await res.blob();
      const disp = res.headers.get('Content-Disposition') || '';
      const match = disp.match(/filename="([^"]+)"/);
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = match ? match[1] : fallbackName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objUrl);
      if (box) {
        box.innerHTML = `<div class="alert alert-success mt-2 mb-0">${esc(okMessage)}</div>`;
      }
    } catch (err) {
      if (box) box.innerHTML = `<div class="alert alert-danger mt-2 mb-0">${esc(err.message)}</div>`;
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = label || '匯出 Excel'; }
    }
  }

  /** 佔比趨勢（圖表右上角）：走勢 + PPT 圖表用兩張表 */
  function downloadTrendExport() {
    const sameStore = isSameStoreMode();
    const qs = new URLSearchParams({ months: String(chartMonths) });
    if (sameStore) qs.set('same_store', '1');
    return downloadExcel(
      `/api/admin/stock/summary/export?${qs.toString()}`,
      sameStore ? 'Shop_Stock_Ratio_AppleToApple.xlsx' : 'Shop_Stock_Ratio.xlsx',
      'btn_stk_export',
      'stk_export_result',
      `已匯出最近 ${chartMonths} 個月的${sameStore ? ' Apple to Apple（同店可比）' : ''}佔比與 RF SKU 趨勢（明細＋PPT 圖表用兩張表）。`,
    );
  }

  /** 當月 MTD 排行榜：匯出全部符合 OM／Shop Nature 篩選店舖（兩個口徑並列） */
  function downloadMtdExport() {
    const date = String(mtdWeekDate || '').slice(0, 10);
    if (!date) {
      const box = $('stk_mtd_export_result');
      if (box) box.innerHTML = '<div class="alert alert-warning mt-2 mb-0">未有可匯出的 MTD 期數，請先上載報表。</div>';
      return Promise.resolve();
    }
    const params = new URLSearchParams();
    params.set('report_date', date);
    params.set('metric', groupMetric);
    if (rankOm) params.set('om', rankOm);
    if (rankNature) params.set('nature', rankNature);
    const count = filterRankRows(Array.isArray(mtdWeekRows) ? mtdWeekRows : []).length;
    const metricLabel = groupMetric === 'sku' ? '不良 SKU 佔比' : '不良存貨值佔比';
    const scope = [
      rankOm ? `OM ${rankOm}` : '',
      rankNature ? (MTD_NATURE_LABELS[rankNature] || rankNature) : '',
    ].filter(Boolean).join(' · ');
    return downloadExcel(
      `/api/admin/stock/mtd/export?${params.toString()}`,
      'Shop_Stock_MTD_Rank.xlsx',
      'btn_stk_mtd_export',
      'stk_mtd_export_result',
      `已匯出 ${date} 的 MTD 排行榜，共 ${count} 間店（按${metricLabel}排序${scope ? `，${scope}` : ''}）。`,
    );
  }

  /** 月結（Month End）$0 SKU 佔比匯出：可選月份（By Month）及 OM／店舖（By Shop） */
  async function openMonthlyExportDialog() {
    const resultBox = $('stk_monthly_export_result');
    if (resultBox) resultBox.innerHTML = '';

    let monthOptions = [];
    try {
      const data = (await aFetch('/api/admin/stock/monthly/options')) || {};
      monthOptions = Array.isArray(data.months) ? data.months : [];
    } catch (err) {
      if (resultBox) {
        resultBox.innerHTML = `<div class="alert alert-danger mt-2 mb-0">未能讀取月份清單：${esc(err.message)}</div>`;
      }
      return;
    }

    if (!monthOptions.length) {
      if (resultBox) {
        resultBox.innerHTML = '<div class="alert alert-warning mt-2 mb-0">未有可匯出的存貨報表批次，請先上載報表。</div>';
      }
      return;
    }

    // 準備店舖與 OM 清單：優先用已快取的 mtdWeekRows / weekRows，否則載入最新一期
    let shopRows = (Array.isArray(mtdWeekRows) && mtdWeekRows.length)
      ? mtdWeekRows
      : (Array.isArray(weekRows) && weekRows.length ? weekRows : []);
    if (!shopRows.length && monthOptions[0] && monthOptions[0].report_date) {
      try {
        const w = (await aFetch(`/api/admin/stock/weeks/${encodeURIComponent(monthOptions[0].report_date)}`)) || {};
        shopRows = Array.isArray(w.rows) ? w.rows : [];
      } catch {
        shopRows = [];
      }
    }

    const omList = [...new Set(shopRows.map((r) => String(r.om || '').trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));

    const sortedShops = shopRows
      .map((r) => ({
        site: String(r.site_code || '').trim().toUpperCase(),
        name: shopLabel(r) || String(r.shop || '').trim(),
        om: String(r.om || '').trim(),
      }))
      .filter((s) => s.site)
      .sort((a, b) => (
        a.om.localeCompare(b.om, 'en', { sensitivity: 'base' })
        || a.name.localeCompare(b.name, 'zh-Hant')
        || a.site.localeCompare(b.site)
      ));

    // 預設勾選最新一個有月結標記的月份；若全庫未有標記月結則勾選最新月份
    const defaultMonth = (monthOptions.find((m) => m.is_month_end) || monthOptions[0]).month;
    const selectedMonths = new Set([defaultMonth]);
    const selectedSites = new Set();

    const monthListHtml = monthOptions.map((m) => {
      const checked = selectedMonths.has(m.month) ? ' checked' : '';
      const badge = m.is_month_end
        ? '<span class="badge bg-blue-lt text-blue ms-1">月結</span>'
        : '<span class="badge bg-secondary-lt text-secondary ms-1">該月最新</span>';
      return `<label class="d-flex align-items-center gap-2 py-1 px-2 border-bottom" style="cursor:pointer;font-size:13px">
        <input type="checkbox" class="form-check-input m-0" data-me-month="${escAttr(m.month)}"${checked}>
        <span class="fw-medium">${esc(m.month)}</span>
        <span class="text-secondary small">(${esc(m.report_date)})</span>
        ${badge}
      </label>`;
    }).join('');

    const omOptionsHtml = `<option value="">全部 OM</option>${omList
      .map((om) => `<option value="${escAttr(om)}">${esc(om)}</option>`)
      .join('')}`;

    const bodyHtml = `
      <div class="mb-3">
        <div class="d-flex align-items-center justify-content-between flex-wrap gap-1 mb-1">
          <label class="form-label mb-0 fw-semibold">1. 選擇月份（By Month · Month End）</label>
          <div class="d-flex gap-1 flex-wrap">
            <button type="button" class="btn btn-sm py-0 px-2" data-me-preset="latest">最新月結</button>
            <button type="button" class="btn btn-sm py-0 px-2" data-me-preset="3m">近 3 個月</button>
            <button type="button" class="btn btn-sm py-0 px-2" data-me-preset="6m">近 6 個月</button>
            <button type="button" class="btn btn-sm py-0 px-2" data-me-preset="all">全選</button>
            <button type="button" class="btn btn-sm py-0 px-2" data-me-preset="none">清除</button>
          </div>
        </div>
        <div class="border rounded" id="stk_me_months" style="max-height:160px;overflow-y:auto">${monthListHtml}</div>
        <div class="text-secondary small mt-1" id="stk_me_month_hint"></div>
      </div>

      <div class="mb-3">
        <label class="form-label mb-1 fw-semibold" for="stk_me_om">2. 篩選 OM（可選）</label>
        <select id="stk_me_om" class="form-select form-select-sm">${omOptionsHtml}</select>
      </div>

      <div class="mb-2">
        <div class="d-flex align-items-center justify-content-between flex-wrap gap-1 mb-1">
          <label class="form-label mb-0 fw-semibold" for="stk_me_shop_q">3. 選擇店舖（By Shop · 不勾選 = 全部店舖）</label>
          <div class="d-flex gap-1">
            <button type="button" class="btn btn-sm py-0 px-2" data-me-shop-action="select_visible">全選目前列表</button>
            <button type="button" class="btn btn-sm py-0 px-2" data-me-shop-action="clear">重設為全部</button>
          </div>
        </div>
        <input type="text" id="stk_me_shop_q" class="form-control form-control-sm mb-1" placeholder="搜尋 Site 或店舖名（例如 上水、HA01）" autocomplete="off">
        <div class="border rounded" id="stk_me_shops" style="max-height:175px;overflow-y:auto"></div>
        <div class="text-secondary small mt-1" id="stk_me_shop_hint"></div>
      </div>

      <p class="text-secondary small mt-2 mb-0">
        匯出檔包含 <b>By OM ($0 SKU佔比)</b> 及 <b>By Shop ($0 SKU佔比)</b>（多於 1 個月會自動附 <b>By Shop 跨月對比</b>），並列 <b>$0 SKU VALUE佔比</b> 與 <b>$0 SKU NO佔比</b>，方便直接填表。
      </p>`;

    await openDialog({
      title: '匯出月結 $0 SKU 佔比（By Month / By Shop）',
      bodyHtml,
      okLabel: '匯出 Excel',
      cancelLabel: '取消',
      maxWidth: '580px',
      onMount: (overlay) => {
        const monthsWrap = overlay.querySelector('#stk_me_months');
        const monthHint = overlay.querySelector('#stk_me_month_hint');
        const omSelect = overlay.querySelector('#stk_me_om');
        const shopInput = overlay.querySelector('#stk_me_shop_q');
        const shopsWrap = overlay.querySelector('#stk_me_shops');
        const shopHint = overlay.querySelector('#stk_me_shop_hint');

        const syncMonthHint = () => {
          if (!monthHint) return;
          const count = selectedMonths.size;
          monthHint.textContent = count
            ? `已選 ${count} 個月（每個月份自動採用該月月結報表；若未標記月結則用該月最新一期）。`
            : '請至少選擇 1 個月份。';
        };

        const syncMonthCheckboxes = () => {
          if (!monthsWrap) return;
          monthsWrap.querySelectorAll('input[data-me-month]').forEach((cb) => {
            cb.checked = selectedMonths.has(cb.dataset.meMonth);
          });
          syncMonthHint();
        };

        const visibleShops = () => {
          const omVal = omSelect ? omSelect.value : '';
          const q = shopInput ? shopInput.value.trim().toLowerCase() : '';
          return sortedShops.filter((s) => {
            if (omVal && s.om !== omVal) return false;
            if (q && !s.site.toLowerCase().includes(q) && !s.name.toLowerCase().includes(q) && !s.om.toLowerCase().includes(q)) {
              return false;
            }
            return true;
          });
        };

        const syncShopHint = () => {
          if (!shopHint) return;
          const omVal = omSelect ? omSelect.value : '';
          if (selectedSites.size > 0) {
            shopHint.textContent = `目前範圍：已指定 ${selectedSites.size} 間店舖${omVal ? `（OM：${omVal}）` : ''}。`;
          } else {
            shopHint.textContent = omVal
              ? `目前範圍：OM ${omVal} 轄下全部店舖。`
              : `目前範圍：全部店舖（共 ${sortedShops.length} 間）。`;
          }
        };

        const renderShops = () => {
          if (!shopsWrap) return;
          const list = visibleShops();
          if (!list.length) {
            shopsWrap.innerHTML = '<div class="text-secondary small p-2">找不到符合的店舖</div>';
          } else {
            shopsWrap.innerHTML = list.map((s) => {
              const checked = selectedSites.has(s.site) ? ' checked' : '';
              return `<label class="d-flex align-items-center gap-2 py-1 px-2 border-bottom" style="cursor:pointer;font-size:13px">
                <input type="checkbox" class="form-check-input m-0" data-me-site="${escAttr(s.site)}"${checked}>
                <span class="text-secondary" style="min-width:48px">${esc(s.site)}</span>
                <span class="flex-fill">${esc(s.name)}</span>
                <span class="text-secondary small">${esc(s.om || '—')}</span>
              </label>`;
            }).join('');
          }
          syncShopHint();
        };

        if (monthsWrap) {
          monthsWrap.addEventListener('change', (e) => {
            const cb = e.target instanceof HTMLInputElement ? e.target : null;
            if (!cb || !cb.dataset.meMonth) return;
            if (cb.checked) selectedMonths.add(cb.dataset.meMonth);
            else selectedMonths.delete(cb.dataset.meMonth);
            syncMonthHint();
          });
        }

        overlay.querySelectorAll('[data-me-preset]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const preset = btn.dataset.mePreset;
            selectedMonths.clear();
            if (preset === 'latest') {
              selectedMonths.add(defaultMonth);
            } else if (preset === '3m') {
              monthOptions.slice(0, 3).forEach((m) => selectedMonths.add(m.month));
            } else if (preset === '6m') {
              monthOptions.slice(0, 6).forEach((m) => selectedMonths.add(m.month));
            } else if (preset === 'all') {
              monthOptions.forEach((m) => selectedMonths.add(m.month));
            }
            syncMonthCheckboxes();
          });
        });

        if (omSelect) {
          omSelect.addEventListener('change', () => {
            // 切換 OM 時清掉唔屬於該 OM 的已選店舖
            const omVal = omSelect.value;
            if (omVal) {
              const allowed = new Set(sortedShops.filter((s) => s.om === omVal).map((s) => s.site));
              for (const site of [...selectedSites]) {
                if (!allowed.has(site)) selectedSites.delete(site);
              }
            }
            renderShops();
          });
        }

        if (shopInput) {
          shopInput.addEventListener('input', renderShops);
        }

        if (shopsWrap) {
          shopsWrap.addEventListener('change', (e) => {
            const cb = e.target instanceof HTMLInputElement ? e.target : null;
            if (!cb || !cb.dataset.meSite) return;
            if (cb.checked) selectedSites.add(cb.dataset.meSite);
            else selectedSites.delete(cb.dataset.meSite);
            syncShopHint();
          });
        }

        overlay.querySelectorAll('[data-me-shop-action]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const action = btn.dataset.meShopAction;
            if (action === 'select_visible') {
              visibleShops().forEach((s) => selectedSites.add(s.site));
            } else if (action === 'clear') {
              selectedSites.clear();
            }
            renderShops();
          });
        });

        syncMonthHint();
        renderShops();
      },
      onOk: async (overlay, setError) => {
        if (!selectedMonths.size) {
          setError('請至少選擇 1 個月份');
          return false;
        }
        const monthsParam = [...selectedMonths].sort((a, b) => a.localeCompare(b));
        const omSelect = overlay.querySelector('#stk_me_om');
        const omVal = omSelect ? omSelect.value.trim() : '';
        const sitesParam = [...selectedSites].sort();

        const params = new URLSearchParams();
        params.set('months', monthsParam.join(','));
        if (omVal) params.set('om', omVal);
        if (sitesParam.length > 0) params.set('sites', sitesParam.join(','));

        const scopeParts = [
          `${monthsParam.length} 個月（${monthsParam.join('、')}）`,
          omVal ? `OM ${omVal}` : '',
          sitesParam.length > 0 ? `指定 ${sitesParam.length} 間店` : '全部店舖',
        ].filter(Boolean).join(' · ');

        await downloadExcel(
          `/api/admin/stock/monthly/export?${params.toString()}`,
          `Zero_SKU_Ratio_MonthEnd_${monthsParam[monthsParam.length - 1]}.xlsx`,
          'btn_stk_monthly_export',
          'stk_monthly_export_result',
          `已匯出月結 $0 SKU 佔比：${scopeParts}（含 By OM 及 By Shop 工作表）。`,
        );
        return true;
      },
    });
  }

  /** RF SKU Dashboard：走勢 + 兩張店舖排名（排名期別跟畫面揀選嗰期） */
  function downloadRfExport() {
    const params = new URLSearchParams();
    params.set('months', String(chartMonths));
    const week = String(selectedWeek || '').slice(0, 10);
    if (week) params.set('report_date', week);
    return downloadExcel(
      `/api/admin/stock/rf/export?${params.toString()}`,
      'Shop_Stock_RF_SKU.xlsx',
      'btn_stk_rf_export',
      'stk_rf_export_result',
      `已匯出 RF SKU 走勢（最近 ${chartMonths} 個月）同店舖排名${week ? `（${week}）` : ''}。`,
    );
  }

  /* ==================== 批次列表 ==================== */

  function currentBatchPageSize() {
    const v = Number(($('stk_batch_page_size') || {}).value || 20);
    return [20, 50, 100].includes(v) ? v : 20;
  }

  function currentWeekPageSize() {
    const v = Number(($('stk_page_size') || {}).value || 20);
    return [20, 50, 100].includes(v) ? v : 20;
  }

  async function loadBatches() {
    const body = $('stk_batches_body');
    if (!body) return;
    try {
      const params = new URLSearchParams({ page: String(batchPage), size: String(currentBatchPageSize()) });
      const data = (await aFetch(`/api/admin/stock/batches?${params.toString()}`)) || {};
      const rows = Array.isArray(data.rows) ? data.rows : [];
      const total = firstNum([data.total]) ?? rows.length;
      const size = currentBatchPageSize();
      const pages = Math.max(1, Math.ceil(total / size));
      if (batchPage > pages) { batchPage = pages; return loadBatches(); }

      if (!rows.length) {
        body.innerHTML = '<tr><td colspan="10" class="text-center text-secondary">尚未上載任何批次</td></tr>';
      } else {
        body.innerHTML = rows.map((row) => {
          const date = String(row.report_date || '').slice(0, 10);
          const cat = row.data_category || 'p90d_0sales';
          const isCurrent = date === selectedWeek && cat === 'p90d_0sales';
          const storeCount = firstNum([row.store_count]);
          const rowCount = firstNum([row.row_count]);
          return `<tr class="${isCurrent ? 'row-selected' : ''}">
            <td><b>${esc(date)}</b>${isCurrent ? '<div class="text-secondary small">明細顯示中</div>' : ''}</td>
            <td>${categoryBadge(cat)}</td>
            <td>${esc(row.report_kind_label || kindLabel(row.report_kind))}</td>
            <td class="text-end">${storeCount === null ? '—' : fmtInt(storeCount)}</td>
            <td class="text-end">${rowCount === null ? '—' : fmtInt(rowCount)}</td>
            <td>${esc(row.note || '')}</td>
            <td>${esc(row.uploaded_by || '')}</td>
            <td class="text-nowrap">${esc(row.created_at || '')}</td>
            <td><code class="stk-hash">${esc(row.content_hash_short || '')}</code></td>
            <td><div class="d-flex gap-1 flex-wrap">
              <button class="btn btn-sm" type="button" data-stk-view="${escAttr(row.id)}" data-stk-date="${escAttr(date)}">明細</button>
              <button class="btn btn-sm btn-outline-primary" type="button" data-stk-edit="${escAttr(row.id)}" data-stk-date="${escAttr(date)}" data-stk-cat="${escAttr(cat)}" data-stk-note="${escAttr(row.note || '')}">改日期／備註</button>
              <button class="btn btn-sm btn-outline-danger" type="button" data-stk-del="${escAttr(row.id)}" data-stk-date="${escAttr(date)}" data-stk-cat="${escAttr(cat)}" data-stk-rows="${rowCount === null ? '' : rowCount}" data-stk-stores="${storeCount === null ? '' : storeCount}">刪除</button>
            </div></td>
          </tr>`;
        }).join('');
      }

      if (globalThis.AdminPager) {
        globalThis.AdminPager.render({
          nav: $('stk_batch_page_numbers'),
          range: $('stk_batch_page_range'),
          page: batchPage,
          total,
          pageSize: size,
          onPage: (page) => { batchPage = page; loadBatches(); },
          unit: '個批次',
        });
      }
    } catch (err) {
      body.innerHTML = `<tr><td colspan="10" class="text-center text-danger">${esc(err.message)}</td></tr>`;
    }
  }

  async function deleteBatch(id, date, rowsParam, storesParam, catParam) {
    const rows = num(rowsParam);
    const stores = num(storesParam);
    const catLabel = categoryLabel(catParam);
    const ok = await confirmStk('確認刪除整個批次？', [
      `報表日期：${date}【${catLabel}】`,
      `將刪除 ${stores === null ? '全部' : stores} 間店的 ${rows === null ? '全部' : rows} 行存貨快照。`,
      '此操作不可還原（會一併刪除該批次的每店快照），並會寫入審計日誌；刪除後 KPI、趨勢與明細即時重算。',
    ], '確認刪除');
    if (!ok) return;
    try {
      const data = (await aFetch(`/api/admin/stock/batches/${encodeURIComponent(id)}`, { method: 'DELETE' })) || {};
      const deletedRows = firstNum([data.deleted_rows]);
      const deletedStores = firstNum([data.deleted_stores]);
      setResult('stk_batch_error', 'success',
        `已刪除「${date}【${catLabel}】」批次（${deletedRows === null ? '—' : deletedRows} 行、${deletedStores === null ? '—' : deletedStores} 店）。`);
      if (selectedWeek === date && catParam !== 'd_item') selectedWeek = '';
      weekPage = 1;
      batchPage = 1;
      await refreshAll();
    } catch (err) {
      setResult('stk_batch_error', 'error', err.message || '刪除失敗');
    }
  }

  async function editBatch(id, date, note, catParam) {
    const catLabel = categoryLabel(catParam);
    const result = await openDialog({
      title: `修改批次「${date}【${catLabel}】」`,
      okLabel: '儲存',
      bodyHtml: `
        <div class="mb-2"><label class="form-label" for="stk_edit_date">報表日期</label>
          <input type="date" id="stk_edit_date" class="form-control" value="${escAttr(date)}"></div>
        <div class="mb-2"><label class="form-label" for="stk_edit_note">備註</label>
          <input type="text" id="stk_edit_note" class="form-control" maxlength="200" value="${escAttr(note || '')}" placeholder="例如 日期揀錯，已修正"></div>
        <p class="text-secondary small mb-0">改日期等於把這批快照移到另一日；如該日期已有同類別批次會顯示衝突提示（可先刪除或以同日上載取代）。</p>`,
      onOk: async (overlay, setError) => {
        const dateEl = overlay.querySelector('#stk_edit_date');
        const noteEl = overlay.querySelector('#stk_edit_note');
        const nextDate = (dateEl ? dateEl.value : '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) { setError('請選擇有效的報表日期。'); return false; }
        try {
          await aFetch(`/api/admin/stock/batches/${encodeURIComponent(id)}`, {
            method: 'PUT',
            body: JSON.stringify({ report_date: nextDate, note: (noteEl ? noteEl.value : '').trim() }),
          });
        } catch (err) {
          if (err.status === 409 || (err.data && err.data.code === 'DATE_CONFLICT')) {
            setError(`「${nextDate}」已經有【${catLabel}】批次，請先刪除該批次，或直接在該日期上載取代。`);
            return false;
          }
          throw err;
        }
        return nextDate;
      },
    });
    if (!result || result === true) return;
    setResult('stk_batch_error', 'success', result === date
      ? `已更新「${date}」批次的備註。`
      : `已把「${date}」改為「${result}」，KPI、趨勢及明細已重新計算。`);
    if (selectedWeek === date) selectedWeek = String(result);
    batchPage = 1;
    await refreshAll();
  }

  /* ==================== 每店明細（該期） ==================== */

  function filteredWeekRows() {
    const q = String((($('stk_q') || {}).value) || '').trim().toLowerCase();
    const only = (($('stk_only') || {}).value) || '';
    const sort = (($('stk_sort') || {}).value) || 'ratio_desc';

    let rows = weekRows.slice();
    if (q) {
      rows = rows.filter((r) => [r.site_code, r.shop, r.om, r.shop_nature].some((v) => String(v || '').toLowerCase().includes(q)));
    }
    if (only === 'worse') rows = rows.filter((r) => (num(r.wow_delta_pt) || 0) > 0.0001);
    if (only === 'better') rows = rows.filter((r) => (num(r.wow_delta_pt) || 0) < -0.0001);

    const pick = sort === 'excess_desc' ? (r) => num(r.deadstock_value)
      : sort === 'wow_desc' ? (r) => num(r.wow_delta_pt)
        : sort === 'rf_desc' ? (r) => num(r.rf_sku_count)
          : sort === 'rf_delta_desc' ? (r) => num(r.rf_sku_delta)
            : sort === 'ovscarry_desc' ? (r) => num(r.ovs_carry_ratio)
              : sort === 'ditem_desc' ? (r) => num(r.d_item_ratio)
                : sort === 'ditem_turnday_desc' ? (r) => num(r.d_item_turnday)
                  : (r) => num(r.ratio);
    rows.sort((a, b) => {
      const av = pick(a);
      const bv = pick(b);
      if (av === null && bv === null) return 0;
      if (av === null) return 1; // 缺值永遠排最後（比 0 更不誤導）
      if (bv === null) return -1;
      return sort === 'ratio_asc' ? av - bv : bv - av;
    });
    return rows;
  }

  /** 由 MTD 排名／RF 排名／批次「明細」跳去每店明細時，自動展開收起咗嘅明細表 */
  function openWeekDetail() {
    const details = $('stk_detail_details');
    if (details) details.open = true;
  }

  function renderWeekRows() {
    const body = $('stk_detail_body');
    if (!body) return;
    const rows = filteredWeekRows();
    const size = currentWeekPageSize();
    const total = rows.length;
    const pages = Math.max(1, Math.ceil(total / size));
    if (weekPage > pages) weekPage = pages;
    if (weekPage < 1) weekPage = 1;
    const pageRows = rows.slice((weekPage - 1) * size, weekPage * size);

    if (!total) {
      body.innerHTML = weekRows.length
        ? '<tr><td colspan="15" class="text-center text-secondary">沒有符合篩選條件的店舖</td></tr>'
        : '<tr><td colspan="15" class="text-center text-secondary">此期沒有店舖數據</td></tr>';
    } else {
      body.innerHTML = pageRows.map((row) => {
        const ratio = num(row.ratio);
        const soh = num(row.shop_stock_value);
        const wow = num(row.wow_delta_pt);
        const rf = num(row.rf_sku_count);
        const prevRf = num(row.prev_rf_sku_count);
        const rfDelta = num(row.rf_sku_delta);
        const ovsRatio = num(row.ovs_carry_ratio);
        const dItemQty = num(row.d_item_qty);
        const dItemVal = num(row.d_item_value);
        const dItemRatio = num(row.d_item_ratio);
        const dItemTurnday = num(row.d_item_turnday);
        const zero = soh === 0 && ratio === null;
        return `<tr>
          <td class="stk-site">${esc(row.site_code || '')}${newTag(row)}</td>
          <td>${esc(shopLabel(row))}</td>
          <td>${esc(row.om || '')}</td>
          <td class="stk-nature" title="${escAttr(natureTitle(row.shop_nature))}">${esc(row.shop_nature || '')}</td>
          <td class="text-end"><b>${fmtInt(rf)}</b></td>
          <td class="text-end text-secondary" title="${escAttr(prevRf === null ? '上期沒有有效 RF 資料' : `上期 ${fmtInt(prevRf)} SKU`)}">${rfDelta === null ? '—' : fmtSignedInt(rfDelta)}</td>
          <td class="text-end" title="不良存貨 SKU 佔店內貨品比率＝No. of Overstock SKU (P90D 0 Sales) ÷ No. of SKU Carry（SKU Carry = RF + ND with Stock）">${ovsRatio === null ? '—' : fmtRatio(ovsRatio)}</td>
          <td class="text-end">${fmtMoney(row.deadstock_value)}</td>
          <td class="text-end">${fmtMoney(row.shop_stock_value)}</td>
          <td class="text-end"><b>${zero ? '—' : fmtRatio(ratio)}</b>${zero ? '<div class="text-secondary small">存貨值 0，除零</div>' : ''}</td>
          <td class="text-end ${wowClass(wow)}">${row.is_new ? `<span class="text-secondary small">${row.new_reason === 'new_store' ? '新店' : '上期無數據'}</span>` : (wow === null ? '—' : `${wowArrow(wow)}${fmtPt(wow)}`)}</td>
          <td class="text-end">${fmtInt(dItemQty)}</td>
          <td class="text-end">${fmtMoney(dItemVal)}</td>
          <td class="text-end"><b>${fmtRatio(dItemRatio)}</b></td>
          <td class="text-end">${dItemTurnday === null ? '—' : `${fmtInt(dItemTurnday)} 日`}</td>
        </tr>`;
      }).join('');
    }

    if (globalThis.AdminPager) {
      globalThis.AdminPager.render({
        nav: $('stk_page_numbers'),
        range: $('stk_page_range'),
        page: weekPage,
        total,
        pageSize: size,
        onPage: (page) => { weekPage = page; renderWeekRows(); },
        unit: '間店',
      });
    }
  }

  /**
   * 「已排除」提示：預設只佔一行，點開才列出店號與店名，
   * 免得十幾間店的清單把 Top 15 擠下去。點店號可直接只看該店明細。
   * groups：[{ rows, label }]，只有有店的組別會顯示。
   */
  function excludedNote(groups, notes) {
    const group = (rows, label) => {
      if (!rows.length) return '';
      const items = rows
        .slice()
        .sort((a, b) => String(a.site_code || '').localeCompare(String(b.site_code || '')))
        .map((row) => `<button type="button" class="stk-excluded-item" data-stk-site="${escAttr(row.site_code || '')}" title="按一下只看 ${escAttr(row.site_code || '')} 的明細"><b>${esc(row.site_code || '')}</b>${esc(shortShop(shopLabel(row)))}</button>`)
        .join('');
      return `<div class="stk-excluded-group"><span class="stk-excluded-label">${label}</span>${items}</div>`;
    };
    return `<details class="stk-excluded" open>
      <summary>已排除 ${notes.join('、')}，不參與排名（仍計入全公司合計與每店明細）。<span class="stk-excluded-hint">看名單</span></summary>
      <div class="stk-excluded-body">${groups.map(({ rows, label }) => group(rows, label)).join('')}</div>
    </details>`;
  }

  /** RF 是實際 SKU 數，不像不良存貨比率排名需要排除新店；所有有效數字都參與。 */
  function renderTop15Rf(week) {
    const wrap = $('stk_rf_top15');
    const label = $('stk_rf_top15_label');
    if (!wrap) return;
    const weekLabel = String(week ?? selectedWeek ?? '').slice(0, 10);
    const candidates = weekRows
      .filter((row) => num(row.rf_sku_count) !== null)
      .sort((a, b) => (num(b.rf_sku_count) || 0) - (num(a.rf_sku_count) || 0)
        || String(a.site_code || '').localeCompare(String(b.site_code || '')));
    if (label) label.textContent = weekLabel
      ? `${weekLabel} · ${candidates.length} 店有 RF 資料`
      : '—';
    if (!candidates.length) {
      wrap.innerHTML = `<div class="text-secondary small">${weekRows.length
        ? '此期沒有有效 No. of RF SKU 資料；空白或無效值不會當作 0。'
        : '上載報表或選擇批次後會顯示 RF SKU 店舖排名。'}</div>`;
      return;
    }

    const ranked = candidates.slice(0, 15);
    const max = Math.max(1, num(ranked[0].rf_sku_count) || 0);
    wrap.innerHTML = ranked.map((row, index) => {
      const rf = num(row.rf_sku_count) || 0;
      const delta = num(row.rf_sku_delta);
      const width = Math.max(2, Math.min(100, (rf / max) * 100));
      const om = String(row.om || '').trim();
      const nature = String(row.shop_nature || '').trim();
      const meta = [om ? `OM ${om}` : '', nature].filter(Boolean).join(' · ');
      return `<button type="button" class="stk-bar-row" data-stk-site="${escAttr(row.site_code || '')}" title="按一下只看 ${escAttr(row.site_code || '')} 的明細">
        <span class="stk-bar-rank">${index + 1}</span>
        <span class="stk-bar-name">
          <span class="stk-bar-title"><b>${esc(row.site_code || '')}</b><span class="stk-bar-shop">${esc(shortShop(shopLabel(row)))}</span></span>
          ${meta ? `<span class="stk-bar-meta" title="${escAttr(natureTitle(nature))}">${esc(meta)}</span>` : ''}
        </span>
        <span class="stk-bar-track"><i style="width:${width.toFixed(1)}%;background:${COLOR_RF}"></i></span>
        <span class="stk-bar-value">${fmtInt(rf)}</span>
        <span class="stk-bar-wow text-secondary" title="RF SKU 較上期">${delta === null ? '' : fmtSignedInt(delta)}</span>
      </button>`;
    }).join('');
  }

  /**
   * 「不良存貨 SKU 佔店內貨品比率」Top 15（＝ No. of Overstock SKU (P90D 0 Sales) ÷ No. of SKU Carry）。
   * 排除規則與價值比率 Top 15 同一套新店規則（報表旗標＋觀察期／上期無數據）。
   * 分子必為分母子集（Carry = RF + ND with Stock 覆蓋店內全部有貨 SKU），比率不超過 100%，
   * 所以不需要最低分母門檻——HA43 這類 RF 極少的店在新分母下是正常數字。
   * 比率 ≥ OVS_CARRY_RATIO_ALERT 以紅色顯示；右側欄顯示分子÷分母原數，方便核對。
   */
  async function loadWeek(date) {
    const target = String(date || '').slice(0, 10);
    setResult('stk_week_error', 'info', '');
    if (!target) {
      weekRows = [];
      weekTotals = null;
      renderTop15Rf('');
      renderWeekRows();
      return;
    }
    try {
      const data = (await aFetch(`/api/admin/stock/weeks/${encodeURIComponent(target)}`)) || {};
      selectedWeek = String(data.report_date || target).slice(0, 10);
      weekRows = Array.isArray(data.rows) ? data.rows : [];
      weekTotals = data.totals || null;
      weekGraceDays = num(data.new_store_grace_days) ?? weekGraceDays;
      const storeCount = firstNum([weekTotals && weekTotals.store_count]) ?? weekRows.length;
      const ratio = firstNum([weekTotals && weekTotals.ratio]);
      const label = $('stk_week_label');
      if (label) {
        label.textContent = `${selectedWeek} · ${storeCount} 店${ratio === null ? '' : ` · 合計佔比 ${fmtRatio(ratio)}`}`;
      }
      renderTop15Rf(selectedWeek);
      if (mtdPeriodInfo && selectedWeek === mtdPeriodInfo.date) {
        mtdWeekDate = selectedWeek;
        mtdWeekRows = weekRows;
        renderMtd();
      }
      renderWeekRows();
    } catch (err) {
      weekRows = [];
      weekTotals = null;
      setResult('stk_week_error', 'error', `未能載入 ${target} 的明細：${err.message}`);
      renderTop15Rf(target);
      renderWeekRows();
    }
  }

  /* ==================== 全面重新整理 ==================== */

  async function refreshAll() {
    // 每次重新整理都重新取 MTD 明細；若主明細剛好是 MTD 期，loadMtdWeek 會直接重用
    mtdWeekDate = '';
    mtdWeekRows = [];
    mtdPeriodInfo = null;
    await loadSummary();
    if (!selectedWeek) {
      const last = latestPoint();
      selectedWeek = last ? String(last.report_date).slice(0, 10) : '';
    }
    await Promise.all([loadBatches(), loadWeek(selectedWeek)]);
    await loadMtdWeek();
  }

  /* ==================== 事件綁定（只綁一次） ==================== */

  function bindEvents() {
    const fileEl = $('stk_file');
    const dateEl = $('stk_date');
    const kindEl = $('stk_kind');

    if (fileEl) {
      fileEl.addEventListener('change', () => {
        const file = fileEl.files && fileEl.files[0];
        const fileName = String((file && file.name) || '');
        if (file && /by[\s_-]*sku/i.test(fileName)) {
          setResultHtml('stk_upload_result', 'warning',
            '提醒：偵測到檔名含 <code>By SKU</code>。此上載區僅接受 <b>I14「By Shop」</b>（每店一行）報表，請確認是否選錯檔案。');
        } else {
          setResult('stk_upload_result', 'info', '');
        }
        const found = dateFromFileName(fileName);
        if (found && dateEl && (!dateEl.value || dateEl.value === autoDate)) {
          dateEl.value = found;
          autoDate = found;
          setDateHint(`已從檔名偵測日期 <b>${esc(found)}</b>，可再手改。`);
        } else if (found && dateEl && dateEl.value !== found) {
          setDateHint(`檔名日期為 <b>${esc(found)}</b>，目前使用 <b>${esc(dateEl.value)}</b>（保留你的手動選擇）。`);
        } else {
          syncDateHint();
        }
      });
    }
    if (dateEl) {
      dateEl.addEventListener('change', () => { autoDate = ''; syncDateHint(); });
    }
    if (kindEl) kindEl.addEventListener('change', () => syncDateHint());

    const uploadBtn = $('btn_stk_upload');
    if (uploadBtn) uploadBtn.addEventListener('click', upload);

    const refreshBtn = $('btn_stk_week_refresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', async () => {
        refreshBtn.disabled = true;
        try { await refreshAll(); } finally { refreshBtn.disabled = false; }
      });
    }

    // 批次表：容器事件代理（明細 / 改日期備註 / 刪除）
    const batchBody = $('stk_batches_body');
    if (batchBody) {
      batchBody.addEventListener('click', (e) => {
        const target = e.target instanceof Element ? e.target.closest('button') : null;
        if (!target) return;
        if (target.dataset.stkView) {
          selectedWeek = String(target.dataset.stkDate || '').slice(0, 10);
          weekPage = 1;
          openWeekDetail();
          loadWeek(selectedWeek).then(() => {
            const card = $('stk_week_label');
            if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
          });
          loadBatches();
          return;
        }
        if (target.dataset.stkEdit) {
          editBatch(target.dataset.stkEdit, String(target.dataset.stkDate || '').slice(0, 10), target.dataset.stkNote || '', target.dataset.stkCat || 'p90d_0sales');
          return;
        }
        if (target.dataset.stkDel) {
          deleteBatch(target.dataset.stkDel, String(target.dataset.stkDate || '').slice(0, 10), target.dataset.stkRows, target.dataset.stkStores, target.dataset.stkCat || 'p90d_0sales');
        }
      });
    }

    // Top 15 RF SKU：按一下只看該店明細（明細表會自動展開）
    const rfTop15El = $('stk_rf_top15');
    if (rfTop15El) {
      rfTop15El.addEventListener('click', (e) => {
        const target = e.target instanceof Element ? e.target.closest('[data-stk-site]') : null;
        if (!target) return;
        openWeekDetail();
        const q = $('stk_q');
        if (q) q.value = target.dataset.stkSite || '';
        weekPage = 1;
        renderWeekRows();
      });
    }

    // MTD 排名：按一下切到該期並只看該店（排名期可能同目前明細期不同）
    // 排行榜與店舖佔比兩個視圖用同一組 data 屬性，行為一致
    ['stk_mtd_rank', 'stk_mtd_share'].forEach((id) => {
      const mtdRank = $(id);
      if (!mtdRank) return;
      mtdRank.addEventListener('click', async (e) => {
        const target = e.target instanceof Element ? e.target.closest('[data-stk-mtd-site]') : null;
        if (!target) return;
        const date = String(target.dataset.stkMtdDate || mtdWeekDate || '').slice(0, 10);
        const site = String(target.dataset.stkMtdSite || '');
        if (date && date !== selectedWeek) {
          selectedWeek = date;
          await loadWeek(date);
        }
        openWeekDetail();
        const q = $('stk_q');
        if (q) q.value = site;
        weekPage = 1;
        renderWeekRows();
        const label = $('stk_week_label');
        if (label && label.scrollIntoView) label.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    });

    // 店舖佔比：只顯示某一個分區（全部／民生區／混合區／遊客區），換組不用重新打 API
    const shareFilter = $('stk_share_nature');
    if (shareFilter) {
      shareFilter.addEventListener('click', (e) => {
        const btn = e.target instanceof Element ? e.target.closest('[data-stk-share-nature]') : null;
        if (!btn) return;
        const next = ['local', 'mix', 'tourist'].includes(btn.dataset.stkShareNature)
          ? btn.dataset.stkShareNature
          : 'all';
        if (next === shareNature) return;
        shareNature = next;
        applyShareNature();
        renderMtdShare();
      });
    }

    // 店舖佔比：OM 下拉（只重畫佔比圖，不重新打 API；與排行榜的 OM 篩選獨立）
    const shareOmEl = $('stk_share_om');
    if (shareOmEl) {
      shareOmEl.addEventListener('change', () => {
        shareOm = String(shareOmEl.value || '');
        renderMtdShare();
      });
    }

    // 排行榜篩選：OM／Shop Nature（只重畫排行表，不重新打 API）
    const rankOmEl = $('stk_rank_om');
    if (rankOmEl) {
      rankOmEl.addEventListener('change', () => {
        rankOm = String(rankOmEl.value || '');
        renderMtdRanking();
      });
    }
    const rankNatureEl = $('stk_rank_nature');
    if (rankNatureEl) {
      rankNatureEl.addEventListener('change', () => {
        rankNature = String(rankNatureEl.value || '');
        renderMtdRanking();
      });
    }

    // MTD 顯示方式切換：排行榜（Top 15 表格）／店舖佔比（分區柱狀排名）／OM 綜合排名
    const mtdSwitch = $('stk_mtd_switch');
    if (mtdSwitch) {
      mtdSwitch.addEventListener('click', (e) => {
        const btn = e.target instanceof Element ? e.target.closest('[data-stk-mtd-view]') : null;
        if (!btn) return;
        const next = ['share', 'om', 'rank'].includes(btn.dataset.stkMtdView)
          ? btn.dataset.stkMtdView
          : 'rank';
        if (next === mtdView) return;
        mtdView = next;
        try { localStorage.setItem('ndrf_admin_stock_mtd_view_v2', mtdView); } catch { /* 私隱模式不可寫，照用記憶體狀態 */ }
        applyMtdView();
      });
    }

    // OM 綜合排名：「看店舖」切到店舖佔比並以該 OM 篩選
    const mtdOm = $('stk_mtd_om');
    if (mtdOm) {
      mtdOm.addEventListener('click', (e) => {
        const btn = e.target instanceof Element ? e.target.closest('[data-stk-om-share]') : null;
        if (!btn) return;
        const om = String(btn.dataset.stkOmShare || '').trim();
        if (!om) return;
        shareOm = om;
        mtdView = 'share';
        try { localStorage.setItem('ndrf_admin_stock_mtd_view_v2', mtdView); } catch { /* 私隱模式不可寫，照用記憶體狀態 */ }
        applyMtdView();
        renderMtdShare();
      });
    }

    // 匯出目前顯示期間的趨勢數字（Excel；不會改任何資料）
    const exportBtn = $('btn_stk_export');
    if (exportBtn) exportBtn.addEventListener('click', downloadTrendExport);

    // MTD 排行榜匯出（全部符合篩選店舖，兩個口徑）
    const mtdExportBtn = $('btn_stk_mtd_export');
    if (mtdExportBtn) mtdExportBtn.addEventListener('click', downloadMtdExport);

    // 月結 $0 SKU 佔比匯出（可選月份 By Month 及店舖 By Shop）
    const monthlyExportBtn = $('btn_stk_monthly_export');
    if (monthlyExportBtn) monthlyExportBtn.addEventListener('click', openMonthlyExportDialog);

    // RF SKU Dashboard 匯出（走勢 + 兩張排名）
    const rfExportBtn = $('btn_stk_rf_export');
    if (rfExportBtn) rfExportBtn.addEventListener('click', downloadRfExport);

    // 核心指標趨勢：指標切換（不良存貨佔比 / 不良 SKU ÷ Carry / D item 佔比 / RF SKU 數）
    const trendMetricEl = $('stk_trend_metric');
    if (trendMetricEl) {
      trendMetricEl.addEventListener('click', (e) => {
        const btn = e.target instanceof Element ? e.target.closest('[data-stk-trend-metric]') : null;
        if (!btn) return;
        const raw = btn.dataset.stkTrendMetric;
        const metric = TREND_METRIC_DEFS[raw] ? raw : 'ratio';
        if (metric === trendMetric) return;
        trendMetric = metric;
        trendMetricEl.querySelectorAll('[data-stk-trend-metric]').forEach((b) => {
          const active = b.dataset.stkTrendMetric === metric;
          b.setAttribute('aria-pressed', String(active));
          b.classList.toggle('is-active', active);
        });
        const series = normalizedSeries(summaryCache);
        if (series.length) renderChart(summaryCache, series);
      });
    }

    // 核心指標趨勢：單位切換（佔比 % / 數值）
    const trendUnitEl = $('stk_trend_unit');
    if (trendUnitEl) {
      trendUnitEl.addEventListener('click', (e) => {
        const btn = e.target instanceof Element ? e.target.closest('[data-stk-trend-unit]') : null;
        if (!btn) return;
        const unit = btn.dataset.stkTrendUnit === 'val' ? 'val' : 'pct';
        if (unit === trendUnit) return;
        trendUnit = unit;
        trendUnitEl.querySelectorAll('[data-stk-trend-unit]').forEach((b) => {
          const active = b.dataset.stkTrendUnit === unit;
          b.setAttribute('aria-pressed', String(active));
          b.classList.toggle('is-active', active);
        });
        const series = normalizedSeries(summaryCache);
        if (series.length) renderChart(summaryCache, series);
      });
    }

    // 核心指標趨勢：自選店舖（全公司 / 單店；單店仍以全公司對照線作參考）
    const chartStoreEl = $('stk_chart_store');
    if (chartStoreEl) {
      chartStoreEl.addEventListener('change', () => {
        loadChartStoreView(chartStoreEl.value);
      });
    }

    // 診斷圖 1：氣泡圖顯示模式（按 OM / Top 10 + Best 10 / 全部店舖）與 OM 篩選
    const bubbleModeEl = $('stk_bubble_mode');
    if (bubbleModeEl) {
      bubbleModeEl.addEventListener('click', (e) => {
        const btn = e.target instanceof Element ? e.target.closest('[data-stk-bubble-mode]') : null;
        if (!btn) return;
        const raw = btn.dataset.stkBubbleMode;
        const next = ['om', 'top_best', 'all'].includes(raw) ? raw : 'om';
        if (next === diagBubbleMode) return;
        diagBubbleMode = next;
        renderDiagBubble();
      });
    }
    const bubbleOmEl = $('stk_bubble_om');
    if (bubbleOmEl) {
      bubbleOmEl.addEventListener('change', () => {
        diagBubbleOm = String(bubbleOmEl.value || '');
        renderDiagBubble();
      });
    }

    // 診斷圖 2：存貨健康結構維度（按 OM / 按分區 / Top 12 異常店）
    const healthDimEl = $('stk_health_dim');
    if (healthDimEl) {
      healthDimEl.addEventListener('click', (e) => {
        const btn = e.target instanceof Element ? e.target.closest('[data-stk-health-dim]') : null;
        if (!btn) return;
        const raw = btn.dataset.stkHealthDim;
        const next = ['om', 'nature', 'store'].includes(raw) ? raw : 'om';
        if (next === diagHealthDim) return;
        diagHealthDim = next;
        healthDimEl.querySelectorAll('[data-stk-health-dim]').forEach((b) => {
          const active = b.dataset.stkHealthDim === next;
          b.setAttribute('aria-pressed', String(active));
          b.classList.toggle('is-active', active);
        });
        renderDiagHealth();
      });
    }

    // 診斷圖 2：存貨健康結構顯示模式（金額 $M / 佔比 %）
    const healthModeEl = $('stk_health_mode');
    if (healthModeEl) {
      healthModeEl.addEventListener('click', (e) => {
        const btn = e.target instanceof Element ? e.target.closest('[data-stk-health-mode]') : null;
        if (!btn) return;
        const next = btn.dataset.stkHealthMode === 'pct' ? 'pct' : 'amount';
        if (next === diagHealthMode) return;
        diagHealthMode = next;
        healthModeEl.querySelectorAll('[data-stk-health-mode]').forEach((b) => {
          const active = b.dataset.stkHealthMode === next;
          b.setAttribute('aria-pressed', String(active));
          b.classList.toggle('is-active', active);
        });
        renderDiagHealth();
      });
    }

    // 核心指標趨勢：放大波動（Y 軸改由數據最低點起）；偏好記住，下次開頁照用
    const zoomBtn = $('btn_stk_zoom_y');
    if (zoomBtn) {
      zoomBtn.addEventListener('click', () => {
        trendZoomY = !trendZoomY;
        syncZoomToggle();
        try {
          localStorage.setItem(TREND_ZOOM_KEY, trendZoomY ? '1' : '0');
        } catch { /* 私隱模式不可寫，照用記憶體狀態 */ }
        const series = normalizedSeries(summaryCache);
        if (series.length) renderChart(summaryCache, series);
      });
    }

    // 趨勢圖顯示期間（3 / 6 / 12 / 24 個月）
    const rangeEls = [$('stk_range')].filter(Boolean);
    if (rangeEls.length) {
      rangeEls.forEach((rangeEl) => {
        rangeEl.addEventListener('click', (e) => {
          const btn = e.target instanceof Element ? e.target.closest('[data-stk-months]') : null;
          if (!btn) return;
          const months = Number(btn.dataset.stkMonths);
          if (!Number.isFinite(months) || months === chartMonths) return;
          chartMonths = months;
          rangeEls.forEach((el) => {
            el.querySelectorAll('[data-stk-months]').forEach((b) => {
              b.setAttribute('aria-pressed', String(Number(b.dataset.stkMonths) === months));
            });
          });
          if (isSameStoreMode()) {
            void loadChartStoreView(SAME_STORE_VALUE);
            return;
          }
          const series = normalizedSeries(summaryCache);
          if (series.length) {
            renderChart(summaryCache, series);
          }
        });
      });
    }

    // 分組小圖：口徑（SKU / 存貨值 / D item）與維度（Shop Nature / OM）
    const groupMetricEl = $('stk_group_metric');
    if (groupMetricEl) {
      groupMetricEl.addEventListener('click', (e) => {
        const btn = e.target instanceof Element ? e.target.closest('[data-stk-group-metric]') : null;
        if (!btn) return;
        const raw = btn.dataset.stkGroupMetric;
        const metric = raw === 'value' ? 'value' : raw === 'd_item' ? 'd_item' : 'sku';
        if (metric === groupMetric) return;
        groupMetric = metric;
        groupMetricEl.querySelectorAll('[data-stk-group-metric]').forEach((b) => {
          const active = b.dataset.stkGroupMetric === metric;
          b.setAttribute('aria-pressed', String(active));
          b.classList.toggle('is-active', active);
        });
        renderMtd();
      });
    }

    const qEl = $('stk_q');
    if (qEl) qEl.addEventListener('input', () => { weekPage = 1; renderWeekRows(); });    ['stk_sort', 'stk_only'].forEach((id) => {
      const el = $(id);
      if (el) el.addEventListener('change', () => { weekPage = 1; renderWeekRows(); });
    });
    const clearBtn = $('btn_stk_clear');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        if ($('stk_q')) $('stk_q').value = '';
        if ($('stk_sort')) $('stk_sort').value = 'ratio_desc';
        if ($('stk_only')) $('stk_only').value = '';
        weekPage = 1;
        renderWeekRows();
      });
    }

    if (globalThis.AdminPager) {
      globalThis.AdminPager.bindSize($('stk_page_size'), WEEK_PAGE_KEY, () => { weekPage = 1; renderWeekRows(); });
      globalThis.AdminPager.bindSize($('stk_batch_page_size'), BATCH_PAGE_KEY, () => { batchPage = 1; loadBatches(); });
    }
  }

  /* ==================== 懶啟動（不依賴 admin:tab-activated） ==================== */

  function start() {
    if (started) return;
    started = true;
    syncDateHint();
    refreshAll();
  }

  function init() {
    const panel = $('panel-stock');
    if (!panel) return;
    // 上次揀嘅 MTD 視圖（排行榜／店舖佔比／OM 綜合排名）；讀不到就維持預設排行榜
    try {
      const saved = localStorage.getItem('ndrf_admin_stock_mtd_view_v2');
      if (saved === 'share' || saved === 'rank' || saved === 'om') mtdView = saved;
    } catch { /* 私隱模式不可讀，用預設值 */ }
    // 佔比趨勢「放大波動」（預設開）；只有明確存過 '0' 才關閉
    try {
      if (localStorage.getItem(TREND_ZOOM_KEY) === '0') trendZoomY = false;
    } catch { /* 私隱模式不可讀，用預設值 */ }
    syncZoomToggle();
    bindEvents();
    mountChartExports();

    // 供程式呼叫重新整理用；admin-ui 的「立即更新」只會呼叫 __zsRefresh（故意不改現有檔案）
    globalThis.__stkRefresh = () => {
      if (!started) { start(); return; }
      refreshAll();
    };

    if (!('IntersectionObserver' in window)) { start(); return; }
    const io = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) { start(); io.disconnect(); }
      });
    }, { rootMargin: '500px 0px' });
    io.observe(panel);

    // 後備：?tab=stock 直接進入時，若 IO 未及觸發就補一次
    window.addEventListener('load', () => {
      if (!started && globalThis.__adminActiveTab === 'stock') start();
    });
    setTimeout(() => {
      if (!started && !panel.hidden && globalThis.__adminActiveTab === 'stock') start();
    }, 1200);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
