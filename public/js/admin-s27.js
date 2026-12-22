/* Admin Backend — S27 Executive Dashboard Upload & Account Manager */
(() => {
  const $ = (id) => document.getElementById(id);
  let loaded = false;
  let csrfToken = '';

  async function ensureCsrf(force = false) {
    if (!csrfToken || force) {
      const d = await fetch('/api/csrf', { credentials: 'same-origin' }).then((r) => r.json());
      csrfToken = d?.token || '';
    }
    return csrfToken;
  }

  async function adminApi(url, opts = {}) {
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
      if (res.status === 401) {
        window.location.href = '/admin/login.html';
        throw new Error('登入已過期，請重新登入');
      }
      throw new Error(data?.error || `請求失敗 (${res.status})`);
    }
    return data;
  }

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtInt = (v) => (v == null ? '—' : Math.round(Number(v)).toLocaleString('en-US'));
  const fmtGmroi = (v) => (v == null ? '—' : `${Number(v).toFixed(2)}×`);
  /**
   * 後端已統一回傳香港時間 "YYYY-MM-DD HH:MM:SS"。
   * 舊資料／其他來源若仍是 ISO（帶 T 或 Z）就在此轉成 HKT（UTC+8），避免顯示 UTC。
   */
  const fmtHKTime = (value) => {
    if (!value) return '';
    const raw = String(value);
    const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(raw);
    if (m && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw)) return `${m[1]} ${m[2]}`;
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return m ? `${m[1]} ${m[2]}` : raw;
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Hong_Kong',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
      .format(d)
      .replace(/,/g, '');
    return parts.trim();
  };

  function showMsg(elId, type, text) {
    const el = $(elId);
    if (!el) return;
    if (!text) {
      el.innerHTML = '';
      return;
    }
    const cls = type === 'error' ? 'alert alert-danger py-2 px-3 mb-2' : 'alert alert-success py-2 px-3 mb-2';
    el.innerHTML = `<div class="${cls}">${esc(text)}</div>`;
  }

  async function loadBatches() {
    const tbody = $('s27_batches_tbody');
    if (!tbody) return;
    tbody.innerHTML = '<tr><td colspan="7" class="text-center text-secondary py-3">載入中…</td></tr>';
    try {
      const data = await adminApi('/api/admin/s27/batches');
      const hint = $('s27_retention_hint');
      if (hint) {
        hint.textContent = `上限 ${data.maxUploadMb || 25} MB · SKU 歷史明細自動保留最近 ${data.detailRetentionWeeks || 26} 週（彙總趨勢永久留底）`;
      }
      const rows = data.batches || [];
      if (!rows.length) {
        tbody.innerHTML = '<tr><td colspan="7" class="text-center text-secondary py-4">尚未上載任何 S27 報表</td></tr>';
        return;
      }
      tbody.innerHTML = rows
        .map(
          (b) => `
        <tr>
          <td class="fw-bold">${esc(b.report_date)}</td>
          <td class="text-truncate" style="max-width:260px;" title="${esc(b.source_filename)}">${esc(b.source_filename)}</td>
          <td class="text-end">${fmtInt(b.total_sku)} / ${fmtInt(b.active_sku)}</td>
          <td class="text-end fw-bold">${fmtGmroi(b.gmroi)}</td>
          <td>${b.has_details ? '<span class="badge bg-green-lt">彙總 + 完整明細</span>' : '<span class="badge bg-secondary-lt">僅彙總</span>'}</td>
          <td class="text-secondary small">${esc(fmtHKTime(b.updated_at))}</td>
          <td class="text-end text-nowrap">
            <a class="btn btn-sm btn-outline-primary" href="/portal/exec.html?date=${encodeURIComponent(b.report_date)}" target="_blank" rel="noopener">預覽</a>
            <button type="button" class="btn btn-sm btn-outline-danger ms-1" data-s27-del="${esc(b.id)}" data-s27-date="${esc(b.report_date)}">刪除</button>
          </td>
        </tr>`,
        )
        .join('');
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="7" class="text-danger text-center py-3">載入失敗：${esc(err.message)}</td></tr>`;
    }
  }

  async function loadAccounts() {
    const tbody = $('s27_exec_accounts_tbody');
    if (!tbody) return;
    tbody.innerHTML = '<tr><td colspan="6" class="text-center text-secondary py-3">載入中…</td></tr>';
    try {
      const data = await adminApi('/api/admin/s27/exec-accounts');
      const rows = data.accounts || [];
      if (!rows.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="text-center text-secondary py-4">尚未建立管理層帳號，請在上方新增（例如 EXEC01）</td></tr>';
        return;
      }
      tbody.innerHTML = rows
        .map(
          (u) => `
        <tr>
          <td class="fw-bold">${esc(u.username)}</td>
          <td>${esc(u.display_name)}</td>
          <td><code class="user-select-all">${esc(u.initial_password || '—')}</code></td>
          <td class="text-secondary small">${u.last_login_at ? esc(fmtHKTime(u.last_login_at)) : '<span title="登入紀錄只保留 90 日；期間內無成功登入紀錄">尚未登入</span>'}</td>
          <td>${u.active ? '<span class="badge bg-green-lt">啟用</span>' : '<span class="badge bg-red-lt">停用</span>'}</td>
          <td class="text-end text-nowrap">
            <button type="button" class="btn btn-sm btn-outline-primary" data-exec-copy="${esc(u.username)}" data-exec-pass="${esc(u.initial_password || '')}">複製登入資料</button>
            <button type="button" class="btn btn-sm btn-outline-warning ms-1" data-exec-reset="${esc(u.id)}" data-exec-name="${esc(u.username)}">重設密碼</button>
            <button type="button" class="btn btn-sm ${u.active ? 'btn-outline-danger' : 'btn-outline-success'} ms-1" data-exec-toggle="${esc(u.id)}" data-exec-active="${u.active ? '1' : '0'}">${u.active ? '停用' : '啟用'}</button>
          </td>
        </tr>`,
        )
        .join('');
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="6" class="text-danger text-center py-3">載入失敗：${esc(err.message)}</td></tr>`;
    }
  }

  function bindEvents() {
    const uploadForm = $('s27_upload_form');
    if (uploadForm) {
      uploadForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fileInput = $('s27_file_input');
        const file = fileInput?.files?.[0];
        if (!file) {
          showMsg('s27_upload_msg', 'error', '請先選擇 S27 Excel (.xlsx) 檔案');
          return;
        }
        const btn = $('s27_upload_btn');
        btn.disabled = true;
        btn.textContent = '串流解析及寫入中…';
        showMsg('s27_upload_msg', '', '');
        try {
          const fd = new FormData();
          fd.append('file', file);
          const customDate = ($('s27_date_override')?.value || '').trim();
          if (customDate) fd.append('report_date', customDate);
          const res = await adminApi('/api/admin/s27/import', {
            method: 'POST',
            body: fd,
          });
          showMsg(
            's27_upload_msg',
            'success',
            `${res.replaced ? '已覆蓋更新' : '成功上載'}期數 ${res.batch.report_date}：共寫入 ${fmtInt(res.skuCount)} 條 SKU（活躍 ${fmtInt(res.batch.active_sku)}，全線 GMROI ${fmtGmroi(res.batch.gmroi)}）`,
          );
          fileInput.value = '';
          if ($('s27_date_override')) $('s27_date_override').value = '';
          await loadBatches();
        } catch (err) {
          showMsg('s27_upload_msg', 'error', err.message || '上載失敗');
        } finally {
          btn.disabled = false;
          btn.textContent = '上載並更新管理層儀表板';
        }
      });
    }

    const batchTbody = $('s27_batches_tbody');
    if (batchTbody) {
      batchTbody.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-s27-del]');
        if (!btn) return;
        const date = btn.dataset.s27Date;
        if (!confirm(`確定要刪除期數 ${date} 的 S27 報表及所有明細？此操作不可復原。`)) return;
        btn.disabled = true;
        try {
          await adminApi(`/api/admin/s27/batches/${encodeURIComponent(btn.dataset.s27Del)}`, {
            method: 'DELETE',
          });
          showMsg('s27_upload_msg', 'success', `已刪除期數 ${date}`);
          await loadBatches();
        } catch (err) {
          showMsg('s27_upload_msg', 'error', err.message || '刪除失敗');
          btn.disabled = false;
        }
      });
    }

    const accForm = $('s27_exec_create_form');
    if (accForm) {
      accForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const username = ($('s27_exec_username')?.value || '').trim();
        const displayName = ($('s27_exec_display')?.value || '').trim();
        const btn = $('s27_exec_create_btn');
        btn.disabled = true;
        showMsg('s27_exec_msg', '', '');
        try {
          const res = await adminApi('/api/admin/s27/exec-accounts', {
            method: 'POST',
            body: JSON.stringify({ username, display_name: displayName }),
          });
          showMsg(
            's27_exec_msg',
            'success',
            `已建立管理層帳號 ${res.account.username}，個人密碼：${res.account.initial_password}`,
          );
          $('s27_exec_username').value = '';
          $('s27_exec_display').value = '';
          await loadAccounts();
        } catch (err) {
          showMsg('s27_exec_msg', 'error', err.message || '建立帳號失敗');
        } finally {
          btn.disabled = false;
        }
      });
    }

    const accTbody = $('s27_exec_accounts_tbody');
    if (accTbody) {
      accTbody.addEventListener('click', async (e) => {
        const copyBtn = e.target.closest('[data-exec-copy]');
        if (copyBtn) {
          const url = `${window.location.origin}/portal/exec.html`;
          const text = `Dear Buyer,\n90 日零銷售店舖回覆與存貨專頁\n網址：${url}\n帳號：${copyBtn.dataset.execCopy}\n密碼：${copyBtn.dataset.execPass}`;
          await navigator.clipboard?.writeText(text).catch(() => undefined);
          showMsg('s27_exec_msg', 'success', `已複製 ${copyBtn.dataset.execCopy} 登入資料到剪貼簿`);
          return;
        }

        const resetBtn = e.target.closest('[data-exec-reset]');
        if (resetBtn) {
          if (!confirm(`確定要為 ${resetBtn.dataset.execName} 重新產生個人密碼？舊密碼會即時失效。`)) return;
          resetBtn.disabled = true;
          try {
            const res = await adminApi(
              `/api/admin/s27/exec-accounts/${encodeURIComponent(resetBtn.dataset.execReset)}/reset-password`,
              { method: 'POST' },
            );
            showMsg('s27_exec_msg', 'success', `${resetBtn.dataset.execName} 新密碼：${res.initial_password}`);
            await loadAccounts();
          } catch (err) {
            showMsg('s27_exec_msg', 'error', err.message || '重設密碼失敗');
            resetBtn.disabled = false;
          }
          return;
        }

        const toggleBtn = e.target.closest('[data-exec-toggle]');
        if (toggleBtn) {
          const nextActive = toggleBtn.dataset.execActive !== '1';
          toggleBtn.disabled = true;
          try {
            await adminApi(
              `/api/admin/s27/exec-accounts/${encodeURIComponent(toggleBtn.dataset.execToggle)}/active`,
              { method: 'PATCH', body: JSON.stringify({ active: nextActive }) },
            );
            await loadAccounts();
          } catch (err) {
            showMsg('s27_exec_msg', 'error', err.message || '更新狀態失敗');
            toggleBtn.disabled = false;
          }
        }
      });
    }
  }

  document.addEventListener('admin:tab-activated', (e) => {
    if (e.detail?.tab === 's27') {
      loaded = true;
      void loadBatches();
      void loadAccounts();
    }
  });

  bindEvents();
  if (globalThis.__adminActiveTab === 's27' && !loaded) {
    loaded = true;
    void loadBatches();
    void loadAccounts();
  }
})();
