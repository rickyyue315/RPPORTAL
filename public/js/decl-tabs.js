(() => {
  // 申報工作區共用：分頁切換（網頁申報／Excel 一次過上載／搵返申請編號）及規則抽屜。
  function initTabs(tablist) {
    const tabs = [...tablist.querySelectorAll('[role="tab"][data-decl-panel]')];
    if (!tabs.length) return;

    function activate(tab, focus) {
      const targetId = tab.dataset.declPanel;
      tabs.forEach((btn) => {
        const active = btn === tab;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
        btn.tabIndex = active ? 0 : -1;
        const panel = document.getElementById(btn.dataset.declPanel);
        if (panel) panel.hidden = !active;
      });
      if (focus) tab.focus();
      if (targetId === 'decl_panel_recover') {
        const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Hong_Kong' });
        const fromEl = document.getElementById('r_from');
        const toEl = document.getElementById('r_to');
        if (fromEl && !fromEl.value) fromEl.value = today;
        if (toEl && !toEl.value) toEl.value = today;
      }
    }

    tabs.forEach((tab, idx) => {
      tab.addEventListener('click', () => activate(tab, false));
      tab.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        e.preventDefault();
        const next = e.key === 'ArrowRight'
          ? tabs[(idx + 1) % tabs.length]
          : tabs[(idx - 1 + tabs.length) % tabs.length];
        activate(next, true);
      });
    });

    const initial = tabs.find((t) => t.classList.contains('is-active')) || tabs[0];
    activate(initial, false);
  }

  function initDrawers() {
    document.querySelectorAll('[data-decl-drawer]').forEach((btn) => {
      const target = document.getElementById(btn.dataset.declDrawer);
      if (!target) return;
      btn.addEventListener('click', () => {
        const open = target.hidden;
        target.hidden = !open;
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        btn.classList.toggle('is-open', open);
      });
    });
  }

  function init() {
    document.querySelectorAll('[data-decl-tabs]').forEach(initTabs);
    initDrawers();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
