/* Shared helpers for the Store / Buyer / SCT portal pages. */
(() => {
  let _csrfToken = null;

  async function ensureCsrf() {
    if (_csrfToken) return _csrfToken;
    try {
      const data = await fetch('/api/csrf', { credentials: 'same-origin' }).then((r) => r.json());
      _csrfToken = data?.token ?? '';
    } catch {
      _csrfToken = '';
    }
    return _csrfToken;
  }

  async function portalApi(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !(options.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
    }
    if (options.method && !['GET', 'HEAD', 'OPTIONS'].includes(options.method.toUpperCase())) {
      const token = await ensureCsrf();
      headers['X-CSRF-Token'] = token;
    }
    const res = await fetch(url, { ...options, headers, credentials: 'same-origin' });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      if (res.status === 403 && !options._csrfRetried && /CSRF/i.test(String(data?.error || ''))) {
        _csrfToken = null;
        return portalApi(url, { ...options, _csrfRetried: true });
      }
      if (res.status === 401 && !options.noRedirect) {
        // Keep ?user= so the login page can pick it up again. OM pages return
        // to the OM login instead of the store gate.
        const loginPath = window.location.pathname.startsWith('/portal/om')
          ? '/portal/om.html'
          : '/portal/';
        window.location.href = loginPath + window.location.search;
        throw new Error('登入已過期');
      }
      if (res.status === 401) {
        const err = new Error(data?.error || '登入已過期');
        err.status = res.status;
        err.data = data;
        throw err;
      }
      const err = new Error(data?.error || `請求失敗 (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function presetUsername() {
    try {
      const v = new URLSearchParams(window.location.search).get('user');
      return v && v.trim() ? v.trim() : '';
    } catch {
      return '';
    }
  }

  const SITE_KEY = 'ndrf_site';
  const PASS_KEY = 'ndrf_portal_pass';
  function storedSite() {
    try {
      return localStorage.getItem(SITE_KEY) || '';
    } catch {
      return '';
    }
  }
  function rememberSite(site) {
    try {
      localStorage.setItem(SITE_KEY, site);
    } catch {}
  }
  function storedPass() {
    try {
      return localStorage.getItem(PASS_KEY) || '';
    } catch {
      return '';
    }
  }
  function rememberPass(pass) {
    try {
      localStorage.setItem(PASS_KEY, pass);
    } catch {}
  }
  function clearPass() {
    try {
      localStorage.removeItem(PASS_KEY);
    } catch {}
  }

  /** Portal login needs the shared password (default SASA1234); it is
   * remembered on this device after the first successful gate entry so
   * return visits stay automatic. */
  async function loginPortal(username, password) {
    return portalApi('/api/portal/auth/login', {
      method: 'POST',
      noRedirect: true,
      body: JSON.stringify({ username, password }),
    });
  }

  async function silentLogin(username) {
    const pass = storedPass();
    if (!pass) {
      const err = new Error('需要輸入密碼');
      err.status = 401;
      throw err;
    }
    try {
      await loginPortal(username, pass);
    } catch (err) {
      if (err && err.status === 401) clearPass();
      throw err;
    }
    return portalApi('/api/portal/auth/me', { noRedirect: true });
  }

  let pendingEnsureSitePromise = null;

  function showSiteGate(preset) {
    return new Promise((resolve) => {
      const prev = document.getElementById('site_gate');
      if (prev) prev.remove();
      const overlay = document.createElement('div');
      overlay.id = 'site_gate';
      overlay.style.cssText = 'position:fixed;inset:0;background:rgba(255,255,255,.96);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px;';
      overlay.innerHTML = `<div class="portal-login-card" style="margin:0">
        <div class="portal-login-brand">
          <img src="/favicon.svg" alt="" aria-hidden="true" width="40" height="40">
          <h1>RP Connect<span class="brand-cn">RP 連繫網</span></h1>
        </div>
        <p class="hint">請輸入你店舖嘅 Site Code（例如 HA02）及密碼（由 RP Team 提供）。輸入一次後此裝置會自動記住。</p>
        <div id="site_gate_error"></div>
        <label for="site_gate_input">Site Code</label>
        <input type="text" id="site_gate_input" autocomplete="off" placeholder="例如 HA02" style="text-transform:uppercase">
        <label for="site_gate_pass" style="margin-top:12px">密碼</label>
        <div style="display:flex;gap:8px;align-items:center">
          <input type="password" id="site_gate_pass" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="密碼" style="flex:1">
          <button type="button" class="btn ghost" id="site_gate_pass_toggle">顯示</button>
        </div>
        <div class="btn-row" style="margin-top:16px">
          <button class="btn" type="button" id="site_gate_go">進入</button>
        </div>
        <p class="hint" style="margin-top:14px;text-align:center">OM 營運經理請使用 <a href="/portal/om.html">OM 登入</a>（輸入 OM 名稱及 OM 專用密碼）。</p>
      </div>`;
      document.body.appendChild(overlay);
      const input = overlay.querySelector('#site_gate_input');
      const passInput = overlay.querySelector('#site_gate_pass');
      const passToggle = overlay.querySelector('#site_gate_pass_toggle');
      if (preset) input.value = preset;
      const go = async () => {
        const btn = overlay.querySelector('#site_gate_go');
        // 由 WhatsApp／電郵複製密碼時常夾帶尾隨空白或換行；伺服器會視為
        // 錯誤密碼。產生器不會產生含空白的密碼，所以一律 trim。
        const pass = (passInput.value || '').trim();
        if (!pass) {
          showAlert(overlay.querySelector('#site_gate_error'), 'error', '請輸入密碼');
          passInput.focus();
          return;
        }
        btn.disabled = true;
        btn.textContent = '載入中…';
        showAlert(overlay.querySelector('#site_gate_error'), '', '');
        try {
          const me = await loginPortal(input.value.trim(), pass);
          rememberPass(pass);
          if ((me.user.role === 'buyer' || me.user.role === 'sct')) {
            window.location.href = '/portal/reviewer.html';
            return;
          }
          if (me.user.role === 'om') {
            window.location.href = '/portal/om.html';
            return;
          }
          if (me.user.role !== 'store' || !me.user.site_code) throw new Error('帳戶無效');
          rememberSite(me.user.site_code);
          overlay.remove();
          resolve(me.user.site_code);
        } catch (err) {
          showAlert(overlay.querySelector('#site_gate_error'), 'error', escapeHtml(err.message));
          btn.disabled = false;
          btn.textContent = '進入';
          // 選取舊值：直接打字就會覆蓋，不必逐字刪。
          passInput.focus();
          passInput.select();
        }
      };
      overlay.querySelector('#site_gate_go').addEventListener('click', go);
      passToggle.addEventListener('click', () => {
        const showing = passInput.type === 'text';
        passInput.type = showing ? 'password' : 'text';
        passToggle.textContent = showing ? '顯示' : '隱藏';
        passInput.focus();
      });
      // 瀏覽器（尤其 Chrome）會自動填入上一個帳戶的密碼，畫面上同樣是一排
      // 圓點，看起來像已輸入正確密碼。登入框每次都應該由空白開始。
      let passTouched = false;
      const markTouched = () => { passTouched = true; };
      passInput.addEventListener('keydown', markTouched);
      passInput.addEventListener('paste', markTouched);
      passInput.addEventListener('input', markTouched);
      const clearAutofill = () => {
        if (!passTouched && passInput.value) passInput.value = '';
      };
      const submitOnEnter = (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } };
      input.addEventListener('keydown', submitOnEnter);
      passInput.addEventListener('keydown', submitOnEnter);
      input.addEventListener('input', () => { input.value = input.value.toUpperCase(); });
      setTimeout(() => {
        (preset ? passInput : input).focus();
        clearAutofill();
      }, 50);
      // Chrome 有時在首次繪製後才填入，所以再補幾次檢查。
      setTimeout(clearAutofill, 400);
      setTimeout(clearAutofill, 1200);
    });
  }

  /**
   * Store page guard: existing session, remembered credentials, then a
   * Site Code + shared password box on the page itself.
   * Resolves with the Site Code.
   */
  async function ensureStoreSiteInternal() {
    try {
      const me = await portalApi('/api/portal/auth/me', { noRedirect: true });
      if (me.user.role === 'store' && me.user.site_code) {
        rememberSite(me.user.site_code);
        return me.user.site_code;
      }
      if (me.user.role === 'buyer' || me.user.role === 'sct') {
        window.location.href = '/portal/reviewer.html';
        throw new Error('role');
      }
      if (me.user.role === 'om') {
        window.location.href = '/portal/om.html';
        throw new Error('role');
      }
    } catch (err) {
      if (err && err.message === 'role') throw err;
    }
    for (const name of [presetUsername(), storedSite()]) {
      if (!name) continue;
      try {
        const me = await silentLogin(name);
        if (me.user.role === 'store' && me.user.site_code) {
          rememberSite(me.user.site_code);
          return me.user.site_code;
        }
        if (me.user.role === 'buyer' || me.user.role === 'sct') {
          window.location.href = '/portal/reviewer.html';
          throw new Error('role');
        }
        if (me.user.role === 'om') {
          window.location.href = '/portal/om.html';
          throw new Error('role');
        }
      } catch (err) {
        if (err && err.message === 'role') throw err;
      }
    }
    try {
      localStorage.removeItem(SITE_KEY);
    } catch {}
    return showSiteGate(presetUsername() || '');
  }

  function ensureStoreSite() {
    if (!pendingEnsureSitePromise) {
      pendingEnsureSitePromise = ensureStoreSiteInternal().finally(() => {
        pendingEnsureSitePromise = null;
      });
    }
    return pendingEnsureSitePromise;
  }

  function goLogin() {
    const name = presetUsername();
    window.location.href = name ? `/portal/?user=${encodeURIComponent(name)}` : '/portal/';
  }

  /**
   * Page guard for store / reviewer pages. Returns the logged-in user when
   * their role is allowed. When the session is missing but a password is
   * remembered (or ?user= is present), it retries automatically; otherwise it
   * routes through the gate to collect the shared password.
   */
  async function ensureUser(roles) {
    const check = (me) => {
      if (me && me.user && roles.includes(me.user.role)) return me;
      goLogin();
      throw new Error('role');
    };
    try {
      return check(await portalApi('/api/portal/auth/me', { noRedirect: true }));
    } catch (err) {
      const name = presetUsername();
      if (name && storedPass()) {
        try {
          await silentLogin(name);
          return check(await portalApi('/api/portal/auth/me', { noRedirect: true }));
        } catch (err2) {
          // fall through to the gate below
        }
      }
      goLogin();
      throw err;
    }
  }

  async function portalMe() {
    return portalApi('/api/portal/auth/me');
  }

  async function portalLogout() {
    try {
      await portalApi('/api/portal/auth/logout', { method: 'POST', body: JSON.stringify({}) });
    } catch {}
    try {
      localStorage.removeItem(SITE_KEY);
      localStorage.removeItem(PASS_KEY);
    } catch {}
    window.location.href = '/portal/';
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showAlert(el, type, message) {
    if (!el) return;
    el.innerHTML = `<div class="alert ${type}">${message}</div>`;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const WORKFLOW_LABELS = {
    legacy: 'Legacy',
    pending: '待審批',
    ready_for_rp: '可供 RP 匯出',
    accepted: '已批准',
    rejected: '已拒絕',
  };

  const ROUTE_LABELS = {
    buyer: 'Buyer',
    sct: 'SCT',
    rp: 'RP',
    legacy: 'Legacy',
  };

  function workflowBadge(status) {
    const label = WORKFLOW_LABELS[status] ?? status ?? '—';
    return `<span class="badge badge-${status ?? 'unknown'}">${escapeHtml(label)}</span>`;
  }

  function statusTimeline(events) {
    if (!Array.isArray(events) || events.length === 0) return '<div class="hint">暫無審批紀錄</div>';
    return events.map((event) => {
      const labels = {
        remark: 'Review Remark',
        accept: '批准 (Accept)',
        reject: '拒絕 (Reject)',
        override: 'Admin Override',
        reopen: 'Admin Reopen',
      };
      const label = labels[event.event_type] ?? event.event_type;
      const detail = event.reject_reason_label
        ? `｜原因：${escapeHtml(event.reject_reason_label)}${event.reject_reason_note ? `（${escapeHtml(event.reject_reason_note)}）` : ''}`
        : '';
      const remark = event.remark ? `<div class="hint">Remark：${escapeHtml(event.remark)}</div>` : '';
      return `<div class="tl-item">
        <div><b>${escapeHtml(label)}</b>（第 ${event.review_round} 回合）${workflowBadge(event.event_type === 'accept' ? 'accepted' : event.event_type === 'reject' ? 'rejected' : '')}</div>
        <div class="hint">${escapeHtml(event.actor)}｜${escapeHtml(event.created_at)}</div>
        ${detail ? `<div class="hint">${detail}</div>` : ''}
        ${remark}
      </div>`;
    }).join('');
  }

  window.portal = {
    api: portalApi,
    me: portalMe,
    ensureUser,
    ensureStoreSite,
    presetUsername,
    logout: portalLogout,
    escapeHtml,
    showAlert,
    el,
    workflowBadge,
    statusTimeline,
    workflowLabels: WORKFLOW_LABELS,
    routeLabels: ROUTE_LABELS,
  };
})();
