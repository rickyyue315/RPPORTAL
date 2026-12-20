(() => {
  const $ = (id) => document.getElementById(id);
  const form = $('login_form');
  const errorEl = $('login_error');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    showAlert(errorEl, '', '');
    const btn = $('btn_login');
    btn.disabled = true;
    btn.textContent = '登入中…';
    const payload = JSON.stringify({
      username: $('login_username').value.trim(),
      password: $('login_password').value,
    });
    try {
      await api('/api/admin/login', { method: 'POST', body: payload });
      window.location.href = '/admin/index.html';
    } catch (err) {
      if (err && err.status === 403 && /CSRF/i.test(String(err.message || ''))) {
        try {
          const fresh = await fetch('/api/csrf', { credentials: 'same-origin' });
          const body = await fresh.json().catch(() => ({}));
          if (body?.token) {
            await api('/api/admin/login', {
              method: 'POST',
              headers: { 'x-csrf-token': body.token },
              body: payload,
            });
            window.location.href = '/admin/index.html';
            return;
          }
        } catch (retryErr) {
          showAlert(errorEl, 'error', escapeHtml(retryErr.message));
          btn.disabled = false;
          btn.textContent = '登入';
          return;
        }
      }
      showAlert(errorEl, 'error', escapeHtml(err.message));
      btn.disabled = false;
      btn.textContent = '登入';
    }
  });
})();
