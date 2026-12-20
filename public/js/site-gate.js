/* Public site gate — shared Store Portal login.
 * Every shop page (90日零銷售回覆、一般 NDRF、Urgent、突發性銷售、行貨退貨)
 * uses the SAME login: Site Code + 密碼 creates one portal session, so
 * logging in on any page unlocks all the others. The session is enforced
 * server-side on submissions; credentials are remembered on this device
 * (same keys as portal.js: 'ndrf_site' / 'ndrf_portal_pass') so return
 * visits stay automatic. Switching shops is done via the switch button.
 */
(() => {
  const SITE_KEY = 'ndrf_site';
  const SHOP_KEY = 'ndrf_shop';
  const PASS_KEY = 'ndrf_portal_pass';

  function storedSite() {
    try { return (localStorage.getItem(SITE_KEY) || '').trim().toUpperCase(); } catch { return ''; }
  }
  function storedShop() {
    try { return localStorage.getItem(SHOP_KEY) || ''; } catch { return ''; }
  }
  function storedPass() {
    try { return localStorage.getItem(PASS_KEY) || ''; } catch { return ''; }
  }
  function rememberSite(site, shop) {
    try {
      localStorage.setItem(SITE_KEY, site);
      if (shop) localStorage.setItem(SHOP_KEY, shop);
    } catch {}
  }
  function rememberPass(pass) {
    try { localStorage.setItem(PASS_KEY, pass); } catch {}
  }
  function clearSite() {
    try {
      localStorage.removeItem(SITE_KEY);
      localStorage.removeItem(SHOP_KEY);
      localStorage.removeItem(PASS_KEY);
    } catch {}
  }

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * CSRF 是「雙重提交」：POST 必須帶 x-csrf-token，且要等於 csrf_token cookie。
   * 這個檔案以前完全沒有帶，於是閘門登入／登出永遠 403「CSRF token 無效」。
   */
  let csrfToken = null;

  async function ensureCsrf(force = false) {
    if (csrfToken && !force) return csrfToken;
    try {
      const res = await fetch('/api/csrf', { credentials: 'same-origin', cache: 'no-store' });
      const data = await res.json();
      csrfToken = (data && data.token) || null;
    } catch {
      csrfToken = null;
    }
    return csrfToken;
  }

  /**
   * POST 並自動帶 CSRF。cookie 被換掉（另一個分頁、cookie 過期）時第一次會
   * 403，這裡會重取 token 再試一次，避免使用者卡在「按極都話 CSRF 無效」。
   */
  async function postWithCsrf(url, body) {
    let last = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await ensureCsrf(attempt > 0);
      const headers = {};
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (token) headers['x-csrf-token'] = token;
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const data = await res.json().catch(() => null);
      last = { res, data };
      const csrfFailed = res.status === 403 && /csrf/i.test(String((data && data.error) || ''));
      if (!csrfFailed) return last;
    }
    return last;
  }

  async function fetchMe() {
    try {
      const res = await fetch('/api/portal/auth/me', { credentials: 'same-origin' });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  /** Real portal login: sets the same session cookie as the portal pages. */
  async function loginPortal(username, password) {
    const { res, data } = await postWithCsrf('/api/portal/auth/login', { username, password });
    if (!res.ok) throw new Error((data && data.error) || '登入失敗，請稍後再試');
    return data;
  }

  async function fetchStore(code) {
    const res = await fetch(`/api/public/stores/${encodeURIComponent(code)}`, { credentials: 'same-origin' });
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok) throw new Error((data && data.error) || 'Site Code 不存在');
    return data.store;
  }

  async function applySessionSite(siteCode) {
    let shop = '';
    try {
      const store = await fetchStore(siteCode);
      shop = store.shop || '';
    } catch {}
    rememberSite(siteCode, shop);
    return { site_code: siteCode, shop };
  }

  function showSiteGate(initial) {
    return new Promise((resolve) => {
      const old = document.getElementById('site_gate');
      if (old) old.remove();
      const overlay = document.createElement('div');
      overlay.id = 'site_gate';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-label', '選擇店舖');
      overlay.innerHTML =
        '<div class="site-gate-card">' +
          '<h1>選擇店舖</h1>' +
          '<p class="hint">請輸入你店舖嘅 Site Code（例如 HA02）及密碼，輸入一次後所有頁面（90日零銷售、Urgent、突發性銷售、行貨退貨、查詢／修改）會自動認到係你嘅店舖。店舖首頁為「90日零銷售回覆」。</p>' +
          '<div id="site_gate_error"></div>' +
          '<label for="site_gate_input">Site Code</label>' +
          '<input type="text" id="site_gate_input" autocomplete="off" placeholder="例如 HA02">' +
          '<label for="site_gate_pass" style="margin-top:12px">密碼</label>' +
          '<div style="display:flex;gap:8px;align-items:center">' +
            '<input type="password" id="site_gate_pass" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="密碼" style="flex:1">' +
            '<button type="button" class="btn ghost" id="site_gate_pass_toggle">顯示</button>' +
          '</div>' +
          '<div class="btn-row" style="margin-top:16px">' +
            '<button class="btn" type="button" id="site_gate_go">進入</button>' +
            '<a class="btn ghost" href="/portal/zero-sales.html">先去零銷售回覆（店舖首頁）</a>' +
          '</div>' +
        '</div>';
      document.body.appendChild(overlay);
      const input = overlay.querySelector('#site_gate_input');
      const passInput = overlay.querySelector('#site_gate_pass');
      const errBox = overlay.querySelector('#site_gate_error');
      const btn = overlay.querySelector('#site_gate_go');
      if (initial) input.value = initial;
      const showErr = (msg) => {
        errBox.innerHTML = msg ? `<div class="alert error">${esc(msg)}</div>` : '';
      };
      const go = async () => {
        const code = (input.value || '').trim().toUpperCase();
        if (!code) { showErr('請輸入 Site Code'); return; }
        // 由 WhatsApp／電郵複製密碼時常夾帶尾隨空白或換行；伺服器會視為
        // 錯誤密碼。產生器不會產生含空白的密碼，所以一律 trim。
        const pass = (passInput.value || '').trim();
        if (!pass) { showErr('請輸入密碼'); passInput.focus(); return; }
        btn.disabled = true;
        btn.textContent = '載入中…';
        showErr('');
        try {
          const me = await loginPortal(code, pass);
          const user = me && me.user;
          if (user && (user.role === 'buyer' || user.role === 'sct')) {
            window.location.href = '/portal/reviewer.html';
            return;
          }
          if (!user || user.role !== 'store' || !user.site_code) throw new Error('帳戶無效');
          rememberPass(pass);
          const applied = await applySessionSite(user.site_code);
          overlay.remove();
          resolve(applied);
        } catch (err) {
          showErr(err.message || '登入失敗');
          btn.disabled = false;
          btn.textContent = '進入';
          // 選取舊值：直接打字就會覆蓋，不必逐字刪。
          passInput.focus();
          passInput.select();
        }
      };
      btn.addEventListener('click', go);
      const passToggle = overlay.querySelector('#site_gate_pass_toggle');
      passToggle.addEventListener('click', () => {
        const showing = passInput.type === 'text';
        passInput.type = showing ? 'password' : 'text';
        passToggle.textContent = showing ? '顯示' : '隱藏';
        passInput.focus();
      });
      // 瀏覽器（尤其 Chrome）會自動填入上一個帳戶的密碼，畫面上同樣是一排
      // 圓點，看起來像已輸入正確密碼。閘門每次都應該由空白開始，所以在
      // 使用者真正動手之前把自動填入的值清掉。
      let passTouched = false;
      const markTouched = () => { passTouched = true; };
      passInput.addEventListener('keydown', markTouched);
      passInput.addEventListener('paste', markTouched);
      passInput.addEventListener('input', markTouched);
      const submitOnEnter = (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } };
      input.addEventListener('keydown', submitOnEnter);
      passInput.addEventListener('keydown', submitOnEnter);
      input.addEventListener('input', () => { input.value = input.value.toUpperCase(); });
      const clearAutofill = () => {
        if (!passTouched && passInput.value) passInput.value = '';
      };
      setTimeout(() => {
        (initial ? passInput : input).focus();
        clearAutofill();
      }, 50);
      // Chrome 有時在首次繪製後才填入，所以再補幾次檢查。
      setTimeout(clearAutofill, 400);
      setTimeout(clearAutofill, 1200);
    });
  }

  function ensureLockBar() {
    let bar = document.getElementById('site_lock_bar');
    if (bar) return bar;
    const anchor = document.getElementById('site_code');
    if (!anchor) return null;
    bar = document.createElement('div');
    bar.id = 'site_lock_bar';
    bar.className = 'site-lock-bar';
    anchor.parentElement.insertBefore(bar, anchor.nextSibling);
    // Keep the raw input for submission but lock it visually.
    return bar;
  }

  function renderLockBar(site, shop) {
    const bar = ensureLockBar();
    if (!bar) return;
    bar.innerHTML =
      `<span class="site-lock-text">已認店：<b>${esc(site)}</b>${shop ? `（${esc(shop)}）` : ''}</span>` +
      ' <button type="button" class="btn ghost btn-switch-site" id="btn_switch_site">轉換店舖</button>';
    const btn = bar.querySelector('#btn_switch_site');
    if (btn) {
      btn.addEventListener('click', async () => {
        try {
          // The shared session is bound to one store; drop it so the next
          // login re-creates it for the other shop.
          await postWithCsrf('/api/portal/auth/logout');
        } catch {}
        clearSite();
        const input = document.getElementById('site_code');
        if (input) { input.value = ''; input.readOnly = false; }
        const info = document.getElementById('store_info');
        if (info) info.textContent = '—';
        const next = await showSiteGate('');
        applySiteToPage(next.site_code, next.shop);
      });
    }
  }

  function applySiteToPage(site, shop) {
    const input = document.getElementById('site_code');
    if (input) {
      input.value = site;
      input.defaultValue = site;
      input.readOnly = true;
      input.setAttribute('aria-readonly', 'true');
      // Trigger the page's own validateSite (urgent.js / sales.js / return.js
      // listen for input and fetch the shop name into #store_info).
      try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch {}
      // Fallback display in case the page script has not run yet.
      const info = document.getElementById('store_info');
      if (info && shop && (info.textContent || '').trim() === '—') {
        info.innerHTML = `<b>${esc(shop)}</b>`;
      }
    }
    // The lookup page has no #site_code input; it shows the session store in
    // the two Site Code boxes instead (both read-only).
    for (const id of ['q_site', 'r_site']) {
      const field = document.getElementById(id);
      if (!field) continue;
      field.value = site;
      field.readOnly = true;
      field.setAttribute('aria-readonly', 'true');
    }
    renderLockBar(site, shop);
    document.dispatchEvent(new CustomEvent('portal:store-info', {
      detail: { site_code: site, shop: shop || '' },
    }));
    try { window.portalNavBadges?.refresh?.(); } catch {}
    // Excel hint: rows must belong to the locked shop.
    const drop = document.getElementById('file_drop');
    if (drop && site) {
      let hint = document.getElementById('site_excel_hint');
      if (!hint) {
        hint = document.createElement('div');
        hint.id = 'site_excel_hint';
        hint.className = 'hint';
        hint.style.marginTop = '8px';
        drop.parentElement.insertBefore(hint, drop);
      }
      hint.innerHTML = `已鎖定店舖 <b>${esc(site)}</b>，Excel 內所有 Site Code 須為同一店舖。`;
    }
  }

  /** Topbar 登出：各版面共用（help.html 用頁內 script 綁同一邏輯）。 */
  function bindLogoutLink() {
    const link = document.getElementById('logout_link');
    if (!link || link.dataset.logoutBound) return;
    link.dataset.logoutBound = '1';
    link.addEventListener('click', async (e) => {
      e.preventDefault();
      try {
        await postWithCsrf('/api/portal/auth/logout');
      } catch {}
      clearSite();
      window.location.href = '/portal/';
    });
  }

  async function initPublicSiteGate() {
    bindLogoutLink();
    const hasSiteInput = !!document.getElementById('site_code');
    // Pages that must always be logged in (e.g. 查詢／修改) opt in with
    // <body data-require-store-login="true">.
    const forceLogin = document.body.dataset.requireStoreLogin === 'true';
    const qSite = document.getElementById('q_site');
    const rSite = document.getElementById('r_site');

    // One shared session across every shop page.
    const me = await fetchMe();
    if (me && me.user && (me.user.role === 'buyer' || me.user.role === 'sct')) {
      window.location.href = '/portal/reviewer.html';
      return;
    }
    const sessionSite = me && me.user && me.user.role === 'store' ? me.user.site_code : '';

    // Other public pages (help/index): auto-fill from session or remembered
    // shop without forcing a login.
    if (!hasSiteInput && !forceLogin) {
      const site = sessionSite || storedSite();
      if (site) {
        if (qSite && !qSite.value) qSite.value = site;
        if (rSite && !rSite.value) rSite.value = site;
      }
      return;
    }

    // 1) Live session (e.g. logged in on 零銷售回覆 already) → straight in.
    if (sessionSite) {
      const applied = await applySessionSite(sessionSite);
      applySiteToPage(applied.site_code, applied.shop);
      return;
    }

    // 2) Remembered credentials → silent re-login.
    const remembered = storedSite();
    const pass = storedPass();
    if (remembered && pass) {
      try {
        await loginPortal(remembered, pass);
        const me2 = await fetchMe();
        if (me2 && me2.user && me2.user.role === 'store' && me2.user.site_code) {
          const applied = await applySessionSite(me2.user.site_code);
          applySiteToPage(applied.site_code, applied.shop);
          return;
        }
      } catch {
        clearSite();
      }
    } else if (remembered) {
      clearSite();
    }

    // 3) Ask for Site Code + 密碼.
    const next = await showSiteGate('');
    applySiteToPage(next.site_code, next.shop);
  }

  window.PublicSiteGate = {
    ensure: initPublicSiteGate,
    getSite: storedSite,
    clear: clearSite,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initPublicSiteGate);
  } else {
    initPublicSiteGate();
  }
})();
