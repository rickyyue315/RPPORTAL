/* Store 90日零銷售回覆 */
(() => {
  const $ = (id) => document.getElementById(id);
  const p = window.portal;
  /** 該週次完整清單（未套用前端狀態／搜尋篩選），讓摘要卡與進度條始終顯示正確總數 */
  let allItems = [];
  let reasons = [];
  let batches = [];
  let currentId = null;
  /** 目前檢視的批次（null = 未載入）；is_open=false 代表已封存、只供查閱 */
  let currentBatch = null;
  let currentSiteCode = '';
  let currentShopName = '';

  /**
   * 指定 SKU 回覆的直 link 可能經 /portal/ 登入頁回到這一頁（?matter=CODE）。
   * 認得就直接轉去事項頁，唔會丟失事項編號；舊 ?task= 連結亦兼容。
   */
  const deepMatter = (() => {
    try {
      const params = new URLSearchParams(window.location.search);
      return (params.get('matter') || params.get('task') || '').trim();
    } catch {
      return '';
    }
  })();
  if (deepMatter) {
    window.location.replace(`/portal/designated-sku.html?matter=${encodeURIComponent(deepMatter)}`);
    return;
  }

  /**
   * 導覽列「指定SKU回覆」待回覆事項數：數字由 nav-badges.js 統一取（每頁一支 API），
   * 這裡只訂閱結果來畫頁頂橫幅，避免同一頁重複打兩次。
   */
  function renderDesignatedBanner(n) {
    const banner = $('ds_pending_banner');
    if (!banner) return;
    banner.hidden = n <= 0;
    banner.innerHTML = n > 0
      ? `<div class="ds-pending-banner"><span>另外還有 <b>${n}</b> 個「指定 SKU 事項」待回覆（與下方 90 日零銷售分開計算）。</span><a href="/portal/designated-sku.html">立即前往填寫 →</a></div>`
      : '';
  }

  document.addEventListener('portal:nav-badges', (e) => {
    renderDesignatedBanner(Number(e.detail && e.detail.designated_sku) || 0);
  });

  function uploadDate(it) {
    return it.batch_date || (it.batch_created_at || '').slice(0, 10);
  }

  function editCount(it) {
    if (typeof it.reply_count === 'number') return it.reply_count;
    return it.status === 'replied' ? 1 : 0;
  }

  function isAutoFilled(it) {
    if (typeof it.auto_filled === 'boolean') return it.auto_filled;
    return !!it.auto_filled_at;
  }

  /** 2 = 初次回覆 + 1 次修改；3 = 系統自動套用 + 2 次修改 */
  function replyLimit(it) {
    const limit = Number(it.reply_limit);
    if (Number.isFinite(limit) && limit >= 2) return limit;
    return isAutoFilled(it) ? 3 : 2;
  }

  function remainingEdits(it) {
    return Math.max(0, replyLimit(it) - editCount(it));
  }

  function canEdit(it) {
    return editCount(it) < replyLimit(it);
  }

  /**
   * 現有回覆是否由其他人（OM 代覆／管理員代填）提交。
   * 店舖自己提交時 replied_by = 自己的帳號（即 Site Code），所以不同就代表被人改過。
   * 系統自動套用的行已在介面標示「自動套用」，不算「被別人改過」。
   */
  function replacedByOther(it) {
    if (isAutoFilled(it)) return '';
    const by = String(it.replied_by || '').trim();
    if (!by) return '';
    const self = String(it.site_code || '').trim().toUpperCase();
    return by.toUpperCase() === self ? '' : by;
  }

  function payloadVal(it, key) {
    return (it.payload && it.payload[key]) || (key === 'SKU' ? it.sku : key === 'Brand' ? '' : '');
  }

  function repeatCount(it) {
    return typeof it.occurrence_count === 'number' ? it.occurrence_count : (it.is_repeat ? 2 : 1);
  }

  function isRepeat(it) {
    if (typeof it.is_repeat === 'boolean') return it.is_repeat;
    return repeatCount(it) >= 2;
  }

  function prevSummary(it) {
    if (!isRepeat(it) || !it.prev_week_label) return '';
    const reason = it.prev_reason_label || (it.prev_status === 'replied' ? '已回覆' : '未回覆');
    return `上週 ${it.prev_week_label}：${reason}`;
  }

  /** 已封存（只供查閱）：is_archived 為新欄位；舊回應只有 is_open，故以其推斷 */
  function isArchivedBatch(b) {
    if (!b) return false;
    if (typeof b.is_archived === 'boolean') return b.is_archived;
    return b.is_open === false && b.reply_required !== false;
  }

  /** 本週無須回覆：批次未封存，但 RP Team 已設定店舖不必逐條回覆 */
  function isNoReplyBatch(b) {
    return !!b && !isArchivedBatch(b) && b.reply_required === false;
  }

  /** 'EYG - EO YUNG GAM(HAN BANG)' 只顯示 Brand Code 'EYG' */
  function brandCode(it) {
    const full = payloadVal(it, 'Brand');
    const code = (full.split(' - ')[0] || '').trim();
    return code || full;
  }

  /** 供應來源：Warehouse（倉）與 Vendor（供應商）分色，方便一眼掃；其他值用中性色 */
  function supplyTone(val) {
    const v = String(val || '').toLowerCase();
    if (v.includes('warehouse')) return ' zs-prop-wh';
    if (v.includes('vendor')) return ' zs-prop-vd';
    return '';
  }

  function isWarehouseItem(it) {
    const supply = String(payloadVal(it, 'Supply Source') || '').toLowerCase();
    return supply.includes('warehouse');
  }

  /** 白話貨源標籤（不推斷缺失值，原表無值則回空字串） */
  function supplyChipHtml(supply) {
    if (!supply) return '';
    const v = supply.toLowerCase();
    if (v.includes('warehouse')) {
      return `<span class="zs-chip-wh zs-prop zs-prop-wh" title="${p.escapeHtml(supply)}：中央倉貨品">倉貨</span>`;
    }
    if (v.includes('vendor')) {
      return `<span class="zs-chip-vd zs-prop zs-prop-vd" title="${p.escapeHtml(supply)}：供應商直接供貨">供應商直供</span>`;
    }
    return `<span class="zs-chip-nd zs-prop">${p.escapeHtml(supply)}</span>`;
  }

  /** 白話 RP Type 標籤（不推斷缺失值，原表無值則回空字串） */
  function rpChipHtml(rp) {
    if (!rp) return '';
    const upper = rp.toUpperCase();
    if (upper === 'RF') {
      return '<span class="zs-chip-rf zs-prop zs-prop-rp" title="RF：系統會按 Safety 自動補貨">自動補貨 (RF)</span>';
    }
    if (upper === 'ND') {
      return '<span class="zs-chip-nd zs-prop zs-prop-rp" title="ND：不會自動補貨">不補貨 (ND)</span>';
    }
    return `<span class="zs-chip-nd zs-prop zs-prop-rp">${p.escapeHtml(rp)}</span>`;
  }

  /** 解析存貨數字供排序與加總（無法解析回 null，絕不當 0） */
  function stockNumeric(it) {
    const raw = String(payloadVal(it, 'Shop Stock Qty (CM)') || payloadVal(it, 'Shop Stock Qty (LM)') || '').replace(/,/g, '').trim();
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * 獨立「本店存貨 & 補貨設定」欄內容：
   * 仍完全使用上載原表欄位（Supply Source / RP Type / Safety Stock (現時) / Shop Stock Qty (CM/LM)），
   * 絕不推斷或補 0；沒有值就不顯示該項。
   */
  function propsLine(it) {
    const supply = String(payloadVal(it, 'Supply Source') || '').trim();
    const rp = String(payloadVal(it, 'RP Type') || '').trim();
    const safety = String(payloadVal(it, 'Safety Stock (現時)') || '').trim();
    const cmStock = String(payloadVal(it, 'Shop Stock Qty (CM)') || '').trim();
    const lmStock = String(payloadVal(it, 'Shop Stock Qty (LM)') || '').trim();
    // CM 為現時存貨；CM 空白才退回 LM（舊批次），避免顯示空白
    const stock = cmStock || lmStock;
    const stockUnit = cmStock ? '件現貨' : (lmStock ? '件(LM)' : '');
    let html = '';
    if (stock || safety) {
      const stockNum = stock
        ? `<span><span class="zs-stock-qty">${p.escapeHtml(stock)}</span><span class="zs-stock-unit">${p.escapeHtml(stockUnit)}</span></span>`
        : '<span class="hint">—</span>';
      const safetyHtml = safety ? `<span class="zs-safety-txt">Safety <b>${p.escapeHtml(safety)}</b></span>` : '';
      html += `<div class="zs-stock-main zs-props-stock">${stockNum}${safetyHtml}</div>`;
    }
    if (supply || rp) {
      const chips = [supplyChipHtml(supply), rpChipHtml(rp)].filter(Boolean).join('');
      html += `<div class="zs-props zs-stock-tags">${chips}</div>`;
    }
    return html || '<span class="hint">—</span>';
  }

  /** 千分位；null / undefined / 非數字一律回空字串（不顯示，不當 0） */
  function fmtNum(v) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return '';
    return v.toLocaleString('en-US');
  }

  /**
   * 全公司同款貨表現（淡藍獨立參考條）：
   *   * 三個數字全部來自該期附上的 By SKU 匯總（與零銷售同一次上載、同一期數）；
   *   * 任何一項缺值就不顯示該項，絕不補 0；
   *   * 只出聚合數字，不出店名、不出排名（與「存貨走勢」頁同一口徑）。
   */
  function companyLine(it) {
    const co = it && it.company;
    if (!co) return '';
    const carry = typeof co.carry_shops === 'number' ? co.carry_shops : null;
    const zero = typeof co.zero_sale_shops === 'number' ? co.zero_sale_shops : null;
    const sold = typeof co.sold_qty_p90d === 'number' ? co.sold_qty_p90d : null;
    const parts = [];
    if (carry !== null) {
      parts.push(`<span>${fmtNum(carry)} 間有貨${zero !== null ? `（${fmtNum(zero)} 間零銷）` : ''}</span>`);
    } else if (zero !== null) {
      parts.push(`<span>${fmtNum(zero)} 間 90 日零銷</span>`);
    }
    if (sold !== null) {
      // 寫明「其他店舖 90 日合計賣出」：免店舖誤讀成自己店賣出或每月銷量
      parts.push(`<span>其他店 90 日共售 <b>${fmtNum(sold)} 件</b></span>`);
    }
    if (!parts.length) return '';

    let verdictTag = '';
    if (sold !== null && carry !== null && carry > 0) {
      const sellingShops = zero !== null ? Math.max(0, carry - zero) : null;
      const activeElsewhere = sold >= 50 && (sellingShops === null || sellingShops >= carry * 0.35);
      verdictTag = activeElsewhere
        ? '<span class="zs-co-tag zs-co-tag--active">別店有銷量 · 留意陳列</span>'
        : '<span class="zs-co-tag zs-co-tag--slow">全公司偏慢銷</span>';
    }

    const tip = [
      '全公司同款貨（同一期 By SKU 報表）',
      sold !== null ? `其他店舖 90 日合計賣出 ${fmtNum(sold)} 件（本舖 90 日 0 件，所以等於全公司合計；不是每月數字）` : '',
      co.monthly_sold !== null && typeof co.monthly_sold === 'number'
        ? `全公司月均約 ${fmtNum(Math.round(co.monthly_sold))} 件`
        : '',
      co.net_sales_p90d !== null && typeof co.net_sales_p90d === 'number'
        ? `90 日 Net Sales HK$${fmtNum(co.net_sales_p90d)}`
        : '',
      '「零銷售」＝該店 90 日內冇賣出且有過量存貨，實際零銷售店舖可能更多',
    ].filter(Boolean).join('｜');

    return `<div class="zs-co-bar zs-props-company" title="${p.escapeHtml(tip)}"><span><b>全公司參考</b>：${parts.join(' · ')}</span>${verdictTag}</div>`;
  }

  async function loadReasons() {
    const data = await p.api('/api/portal/zero-sales/reasons');
    reasons = data.reasons || [];
    $('reply_reason').innerHTML = reasons.map((r) => `<option value="${p.escapeHtml(r.code)}">${p.escapeHtml(r.label)}</option>`).join('');
  }

  async function loadBatches(preserveSelection = false) {
    const prev = preserveSelection && $('f_batch') ? $('f_batch').value : '';
    const data = await p.api('/api/portal/zero-sales/batches');
    batches = data.batches || [];
    const sel = $('f_batch');
    if (!batches.length) {
      sel.innerHTML = '<option value="all">暫無派發</option>';
      sel.value = 'all';
      return;
    }
    const fallback = (batches.find((b) => b.is_open)
      || batches.find((b) => !isArchivedBatch(b))
      || batches[0]).id;
    sel.innerHTML = batches.map((b) => {
      const archived = isArchivedBatch(b);
      const noReply = isNoReplyBatch(b);
      const latest = b.id === batches[0].id ? ' — 最新' : '';
      const label = archived
        ? `${b.week_label}（已封存 · ${b.total} 隻）`
        : noReply
          ? `${b.week_label}（無須回覆 · ${b.total} 隻）${latest}`
          : `${b.week_label}（${b.pending} 待回覆 / ${b.total}）${latest}`;
      return `<option value="${p.escapeHtml(b.id)}">${p.escapeHtml(label)}</option>`;
    }).join('');
    if (preserveSelection && prev && batches.some((b) => b.id === prev)) sel.value = prev;
    else sel.value = fallback;
  }

  /** 匯出用篩選參數：確保匯出 Excel 與目前畫面篩選一致 */
  function exportParams() {
    const statusVal = $('f_status') ? $('f_status').value : '';
    const params = new URLSearchParams();
    if (statusVal === 'repeat') {
      params.set('repeat', '1');
    } else if (statusVal === 'auto') {
      params.set('auto', '1');
    } else if (statusVal) {
      params.set('status', statusVal);
    }
    const batch = $('f_batch') ? $('f_batch').value : '';
    if (batch && batch !== 'all') params.set('batch_id', batch);
    const q = ($('f_search') ? $('f_search').value : '').trim();
    const onlyWh = Boolean($('f_only_wh') && $('f_only_wh').checked);
    if (onlyWh) params.set('only_wh', '1');
    if (q) params.set('q', q);
    return params;
  }

  /** 更新分段分頁籤「90日零銷售回覆」右側即時徽章 */
  function updateTabBadge(archived, noReply, pendingN, totalN) {
    const el = $('tab_badge_zs');
    if (!el) return;
    if (!totalN) {
      el.textContent = '暫無清單';
      el.className = 'ptab-badge ptab-badge--neutral';
      return;
    }
    if (noReply) {
      el.textContent = '無須回覆';
      el.className = 'ptab-badge ptab-badge--info';
      return;
    }
    if (archived) {
      el.textContent = '歷史唯讀';
      el.className = 'ptab-badge ptab-badge--neutral';
      return;
    }
    if (pendingN > 0) {
      el.textContent = `${pendingN} 待回覆`;
      el.className = 'ptab-badge ptab-badge--warn';
    } else {
      el.textContent = '已全部完成 ✓';
      el.className = 'ptab-badge ptab-badge--ok';
    }
  }

  /** 為每隻 SKU 分配當週 Top 10 序號（按現貨量高至低，缺值依後端原序） */
  function assignRanks(list) {
    const indexed = list.map((it, idx) => ({ it, idx, qty: stockNumeric(it) }));
    const hasQty = indexed.some((x) => x.qty !== null);
    if (hasQty) {
      indexed.sort((a, b) => {
        const qa = a.qty === null ? -1 : a.qty;
        const qb = b.qty === null ? -1 : b.qty;
        return qb - qa || a.idx - b.idx;
      });
    }
    indexed.forEach((x, i) => { x.it._rank = i + 1; });
  }

  function renderStatCards(archived, noReply) {
    const wrap = $('zs_stat_cards');
    if (!wrap) return;
    const total = allItems.length;
    const pendingN = allItems.filter((i) => i.status === 'pending').length;
    const autoN = allItems.filter((i) => i.status === 'replied' && isAutoFilled(i)).length;
    const repeatN = allItems.filter(isRepeat).length;
    const whN = allItems.filter(isWarehouseItem).length;
    const activeStatus = $('f_status') ? $('f_status').value : '';
    const onlyWh = Boolean($('f_only_wh') && $('f_only_wh').checked);

    if (noReply) {
      let stockSum = 0;
      let hasStock = false;
      allItems.forEach((it) => {
        const q = stockNumeric(it);
        if (q !== null) { stockSum += q; hasStock = true; }
      });
      wrap.innerHTML = [
        `<button type="button" class="zs-stat-card${!activeStatus && !onlyWh ? ' is-selected' : ''}" data-stat-filter="all">`
          + `<span class="zs-stat-label">本週參考清單</span>`
          + `<span class="zs-stat-num">${total}<span class="zs-stat-unit">隻</span></span>`
          + `<span class="zs-stat-sub">無須回覆，專注銷售或回倉</span>`
        + `</button>`,
        `<button type="button" class="zs-stat-card${activeStatus === 'repeat' ? ' is-selected' : ''}" data-stat-filter="repeat">`
          + `<span class="zs-stat-label zs-stat-label--danger">重複上榜（≥2次）</span>`
          + `<span class="zs-stat-num zs-stat-num--danger">${repeatN}<span class="zs-stat-unit">隻</span></span>`
          + `<span class="zs-stat-sub">建議優先促銷或處理</span>`
        + `</button>`,
        `<button type="button" class="zs-stat-card${onlyWh ? ' is-selected' : ''}" data-stat-filter="wh">`
          + `<span class="zs-stat-label zs-stat-label--wh">倉貨</span>`
          + `<span class="zs-stat-num">${whN}<span class="zs-stat-unit">隻</span></span>`
          + `<span class="zs-stat-sub">點此一鍵篩出中央倉貨</span>`
        + `</button>`,
        `<div class="zs-stat-card is-static">`
          + `<span class="zs-stat-label">清單總現貨量</span>`
          + `<span class="zs-stat-num">${hasStock ? fmtNum(stockSum) : '—'}${hasStock ? '<span class="zs-stat-unit">件</span>' : ''}</span>`
          + `<span class="zs-stat-sub">本店 90 日零銷存貨合計</span>`
        + `</div>`,
      ].join('');
    } else {
      wrap.innerHTML = [
        `<button type="button" class="zs-stat-card${!activeStatus ? ' is-selected' : ''}" data-stat-filter="all">`
          + `<span class="zs-stat-label">本週全部 SKU</span>`
          + `<span class="zs-stat-num">${total}<span class="zs-stat-unit">隻</span></span>`
          + `<span class="zs-stat-sub">按存貨量高至低排序</span>`
        + `</button>`,
        `<button type="button" class="zs-stat-card${pendingN > 0 && !archived ? ' zs-stat-card--pending' : ''}${activeStatus === 'pending' ? ' is-selected' : ''}" data-stat-filter="pending">`
          + `<span class="zs-stat-label zs-stat-label--warn">${archived ? '截止時未回覆' : '尚待回覆'}</span>`
          + `<span class="zs-stat-num zs-stat-num--warn">${pendingN}<span class="zs-stat-unit">隻</span></span>`
          + `<span class="zs-stat-sub">${archived ? '已截止，僅供查閱' : (pendingN > 0 ? '點此只看未回覆' : '本週已全部完成！')}</span>`
        + `</button>`,
        `<button type="button" class="zs-stat-card${activeStatus === 'auto' ? ' is-selected' : ''}" data-stat-filter="auto">`
          + `<span class="zs-stat-label zs-stat-label--auto">↻ 自動套用 · 請確認</span>`
          + `<span class="zs-stat-num zs-stat-num--auto">${autoN}<span class="zs-stat-unit">隻</span></span>`
          + `<span class="zs-stat-sub">沿用上週回覆，可再改 2 次</span>`
        + `</button>`,
        `<button type="button" class="zs-stat-card${activeStatus === 'repeat' ? ' is-selected' : ''}" data-stat-filter="repeat">`
          + `<span class="zs-stat-label zs-stat-label--danger">重複上榜（≥2次）</span>`
          + `<span class="zs-stat-num zs-stat-num--danger">${repeatN}<span class="zs-stat-unit">隻</span></span>`
          + `<span class="zs-stat-sub">仍未售出，需重點跟進</span>`
        + `</button>`,
      ].join('');
    }

    wrap.querySelectorAll('[data-stat-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.statFilter;
        if (key === 'wh') {
          if ($('f_only_wh')) $('f_only_wh').checked = !$('f_only_wh').checked;
        } else if (key === 'all') {
          if ($('f_status')) $('f_status').value = '';
          if (noReply && $('f_only_wh')) $('f_only_wh').checked = false;
        } else if ($('f_status')) {
          $('f_status').value = $('f_status').value === key ? '' : key;
        }
        renderStatCards(archived, noReply);
        render();
      });
    });
  }

  async function loadList() {
    const batchVal = $('f_batch') ? $('f_batch').value : '';
    currentBatch = batches.find((b) => b.id === batchVal) || null;
    const archived = isArchivedBatch(currentBatch);
    const noReply = isNoReplyBatch(currentBatch);

    const statusField = $('f_status_field');
    if (statusField) statusField.hidden = noReply;
    if (noReply && $('f_status') && $('f_status').value && $('f_status').value !== 'repeat') {
      $('f_status').value = '';
    }

    const params = new URLSearchParams();
    if (batchVal && batchVal !== 'all') params.set('batch_id', batchVal);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const data = await p.api(`/api/portal/zero-sales/my${qs}`);
    allItems = data.items || [];
    assignRanks(allItems);

    currentSiteCode = data.site_code || currentSiteCode;
    currentShopName = data.shop || '';
    document.dispatchEvent(new CustomEvent('portal:store-info', {
      detail: { site_code: currentSiteCode, shop: currentShopName },
    }));

    const total = allItems.length;
    const replied = allItems.filter((i) => i.status === 'replied').length;
    const pendingN = allItems.filter((i) => i.status === 'pending').length;
    const rate = total ? Math.round((replied / total) * 100) : 0;
    const shopLabel = currentShopName ? `${p.escapeHtml(currentSiteCode)} ${p.escapeHtml(currentShopName)}` : p.escapeHtml(currentSiteCode);
    const weekLabel = currentBatch ? currentBatch.week_label : '全部週次';
    const firstDate = allItems.length ? uploadDate(allItems[0]) : '';
    const latestOpen = batches.find((b) => b.is_open);

    // 週次狀態膠囊
    const stateBadge = $('zs_week_state');
    if (stateBadge) {
      stateBadge.hidden = !currentBatch;
      if (archived) {
        stateBadge.textContent = '已封存（只供查閱）';
        stateBadge.className = 'zs-week-state zs-week-state--archived';
      } else if (noReply) {
        stateBadge.textContent = '本週無須回覆';
        stateBadge.className = 'zs-week-state zs-week-state--noreply';
      } else {
        stateBadge.textContent = '開放回覆中';
        stateBadge.className = 'zs-week-state zs-week-state--open';
      }
    }

    // 清楚一句話講明「你而家睇緊乜」
    const datePart = firstDate ? `（上載日期 ${p.escapeHtml(firstDate)}）` : '';
    if (archived) {
      $('site_info').innerHTML = `正在查看 <b>${shopLabel}</b> 的 <b>${p.escapeHtml(weekLabel)}</b> 歷史封存紀錄${datePart}`;
    } else if (noReply) {
      $('site_info').innerHTML = `正在查看 <b>${shopLabel}</b> 的 <b>${p.escapeHtml(weekLabel)}</b>${datePart} — 供銷售及回倉參考，<b>不計回覆率</b>`;
    } else {
      $('site_info').innerHTML = `正在查看 <b>${shopLabel}</b> 的 <b>${p.escapeHtml(weekLabel)}</b>${datePart} — 本店過去 90 日零銷售、存貨量最高的 Top 10`;
    }

    // 情境提示橫幅（只喺封存／無須回覆時顯示）
    const bannerEl = $('zs_state_banner');
    if (bannerEl) {
      if (archived) {
        bannerEl.innerHTML = `<div class="zs-archived-banner"><b>${p.escapeHtml(weekLabel)} 已封存</b> — 此週次已截止，僅供查閱過往回覆。`
          + (latestOpen
            ? ` 最新可回覆週次為 <b>${p.escapeHtml(latestOpen.week_label)}</b>。<button type="button" class="btn ghost btn-sm" id="zs_goto_latest">前往最新一週</button>`
            : ' 目前未有開放回覆的週次，請等待 RP Team 派發新一週。')
          + `</div>`;
      } else if (noReply) {
        const notice = (currentBatch && currentBatch.reply_notice ? String(currentBatch.reply_notice).trim() : '');
        bannerEl.innerHTML = `<div class="zs-no-reply-banner"><b>${p.escapeHtml(weekLabel)} 本週無須逐條回覆</b> — RP Team 已設定此週不用回覆，以下 <b>${total}</b> 隻 SKU 供本店優先安排<b>銷售或回倉</b>，不會計算逾期。`
          + (notice ? `<div class="zs-no-reply-notice">RP Team 訊息：${p.escapeHtml(notice)}</div>` : '')
          + `</div>`;
      } else {
        bannerEl.innerHTML = '';
      }
    }

    const goto = document.getElementById('zs_goto_latest');
    if (goto && latestOpen) {
      goto.addEventListener('click', () => {
        $('f_batch').value = latestOpen.id;
        $('btn_refresh').click();
      });
    }

    // 進度條 + 文字
    const progressRow = $('zs_progress_row');
    const bar = $('zs_progress_bar');
    const pText = $('zs_progress_text');
    if (progressRow) progressRow.hidden = noReply || total === 0;
    if (bar) {
      const archivedRate = currentBatch && currentBatch.total
        ? Math.round((currentBatch.replied / currentBatch.total) * 100)
        : rate;
      bar.style.width = `${archived ? archivedRate : rate}%`;
      bar.classList.toggle('is-archived', archived || noReply);
    }
    if (pText) {
      pText.textContent = archived
        ? `歷史回覆率 ${replied} / ${total}（${rate}%）`
        : `已完成 ${replied} / ${total}（${rate}%）${pendingN > 0 ? ` · 尚餘 ${pendingN} 隻待回覆` : ' · 全部完成！'}`;
    }

    updateTabBadge(archived, noReply, pendingN, total);
    renderStatCards(archived, noReply);
    render();
  }

  function statusBadgeHtml(it, archived, rowNoReply) {
    const replied = it.status === 'replied';
    const auto = isAutoFilled(it);
    if (archived) {
      return `<span class="badge-archived">${replied ? '已回覆 · 已封存' : (rowNoReply ? '無須回覆 · 已封存' : '未回覆 · 已截止')}</span>`;
    }
    if (rowNoReply) {
      return '<span class="badge-no-reply">無須回覆</span>';
    }
    if (!replied) {
      return '<span class="badge-pending">待回覆</span>';
    }
    if (auto) {
      return '<span class="badge-auto-confirm">自動套用 · 請確認</span>';
    }
    return '<span class="badge-replied">已回覆</span>';
  }

  function replyCellHtml(it, archived, rowNoReply) {
    const replied = it.status === 'replied';
    const auto = isAutoFilled(it);
    const left = remainingEdits(it);
    const locked = !canEdit(it);

    let html = '';
    if (rowNoReply && !replied) {
      html = '<span class="hint">本週無須填寫</span>';
    } else if (replied) {
      html = `<div class="zs-reply-main">${p.escapeHtml(it.reason_label || '')}</div>`
        + (it.reason_note ? `<div class="hint" style="margin-top:2px">${p.escapeHtml(it.reason_note)}</div>` : '');
      if (auto) {
        const source = it.auto_filled_from_week ? `上週（${it.auto_filled_from_week}）` : '上次';
        html += `<div class="zs-auto-note">系統沿用${p.escapeHtml(source)}回覆${locked ? '；修改機會已用完' : `；請確認或修改（餘 ${left} 次）`}</div>`;
      }
    } else {
      html = archived ? '<span class="hint">未回覆</span>' : '<span class="zs-reply-empty">尚未填寫原因</span>';
    }

    if (isRepeat(it) && it.prev_week_label) {
      if (it.prev_status === 'pending') {
        html += `<div class="zs-prev-box zs-prev-box--warn">上週 ${p.escapeHtml(it.prev_week_label)} 未回覆，仍未改善</div>`;
      } else if (!auto) {
        const prev = prevSummary(it);
        const prevNote = it.prev_reason_note ? `（${p.escapeHtml(it.prev_reason_note)}）` : '';
        html += `<div class="zs-prev-box">${p.escapeHtml(prev)}${prevNote}</div>`;
      }
    }
    return html;
  }

  function actionBtnHtml(it, archived, rowNoReply) {
    if (archived || rowNoReply) {
      return `<span class="zs-closed">${archived ? '已截止' : '只供參考'}</span>`;
    }
    const n = editCount(it);
    const left = remainingEdits(it);
    const locked = !canEdit(it);
    const auto = isAutoFilled(it);
    const needReply = it.status === 'pending';
    const highlight = auto && !locked && n > 0;
    const label = needReply
      ? '立即回覆'
      : locked
        ? '已鎖定'
        : (auto ? `確認／修改（餘${left}次）` : `修改（餘${left}次）`);
    const title = needReply
      ? '此 SKU 仍需要回覆'
      : (locked ? '修改機會已用完，如需更改請聯絡 RP Team' : `仍可修改 ${left} 次`);
    return `<button class="btn ghost${needReply ? ' zs-reply-needed' : ''}${highlight ? ' zs-edit-highlight' : ''}" data-reply="${p.escapeHtml(it.id)}" ${locked ? 'disabled' : ''} title="${p.escapeHtml(title)}">${label}</button>`;
  }

  function render() {
    const archived = isArchivedBatch(currentBatch);
    const noReply = isNoReplyBatch(currentBatch);
    const statusVal = $('f_status') ? $('f_status').value : '';
    const onlyWh = Boolean($('f_only_wh') && $('f_only_wh').checked);
    const q = ($('f_search') ? $('f_search').value : '').trim().toUpperCase();

    const resetBtn = $('btn_reset_filters');
    if (resetBtn) resetBtn.hidden = !(statusVal || onlyWh || q);

    const filtered = allItems.filter((it) => {
      if (statusVal === 'pending' && it.status !== 'pending') return false;
      if (statusVal === 'replied' && it.status !== 'replied') return false;
      if (statusVal === 'auto' && !(it.status === 'replied' && isAutoFilled(it))) return false;
      if (statusVal === 'repeat' && !isRepeat(it)) return false;
      if (onlyWh && !isWarehouseItem(it)) return false;
      if (q) {
        const sup = String(it.payload && it.payload['Supply Source'] || '');
        const rp = String(it.payload && it.payload['RP Type'] || '');
        const hay = [
          it.sku,
          it.payload && it.payload['Brand'],
          it.payload && it.payload['SKU Desc'],
          sup,
          sup.toLowerCase().includes('warehouse') ? '倉貨' : (sup.toLowerCase().includes('vendor') ? '供應商' : ''),
          rp,
          rp.toUpperCase() === 'RF' ? '自動補貨' : (rp.toUpperCase() === 'ND' ? '不補貨' : ''),
        ].filter(Boolean).join(' ').toUpperCase();
        return hay.includes(q);
      }
      return true;
    }).sort((a, b) => {
      const rankOf = (x) => (x.status === 'pending' ? 0 : (isAutoFilled(x) ? 1 : 2));
      return rankOf(a) - rankOf(b) || (a._rank || 0) - (b._rank || 0);
    });

    const cardsWrap = $('zs_cards');
    const cc = $('zs_count');

    if (!filtered.length) {
      const emptyMsg = archived
        ? '此週次沒有符合條件的歷史紀錄。'
        : (noReply ? '此週次沒有符合條件的 SKU — 試下清除搜尋字或重設篩選。' : '暫無符合條件的 SKU — 試下點「全部」或重設篩選。');
      $('zs_list').innerHTML = `<div class="empty" style="padding:36px 16px">${emptyMsg}</div>`;
      if (cardsWrap) cardsWrap.innerHTML = `<div class="empty" style="padding:28px 16px">${emptyMsg}</div>`;
      if (cc) cc.textContent = `顯示 0 / ${allItems.length} 筆`;
      return;
    }

    const showWeekInRank = !currentBatch;
    let tableHtml = `<table class="zs-table zs-table--store"><thead><tr>`
      + `<th class="zs-c-rank" title="按本店 90 日零銷售存貨量由高至低排序">${showWeekInRank ? '週次' : '#'}</th>`
      + `<th>貨品資料 ＋ 全公司 90 日參考</th>`
      + `<th>本店存貨 &amp; 補貨設定</th>`
      + `<th>回覆狀態</th>`
      + `<th class="zs-c-reply">本週回覆 ／ 上週對照</th>`
      + `<th style="text-align:right">操作</th>`
      + `</tr></thead><tbody>`;

    let cardsHtml = '';

    filtered.forEach((it) => {
      const rowNoReply = it.reply_required === false;
      const rc = repeatCount(it);
      const rowClass = archived ? 'zs-archived' : (isRepeat(it) ? 'zs-repeat' : '');
      const repeatBadge = isRepeat(it)
        ? `<span class="badge-repeat">第${rc}次上榜</span>`
        : '<span class="zs-first-tag">首次上榜</span>';
      const brand = brandCode(it);
      const brandHtml = brand ? `<span class="zs-brand-pill">${p.escapeHtml(brand)}</span>` : '';
      const rankCell = showWeekInRank
        ? p.escapeHtml(it.week_label || '—')
        : `<span class="zs-rank-pill">${it._rank || '—'}</span>`;
      const desc = p.escapeHtml(payloadVal(it, 'SKU Desc'));
      const stockHtml = propsLine(it);
      const coHtml = companyLine(it);
      const badgeHtml = statusBadgeHtml(it, archived, rowNoReply);
      const replyHtml = replyCellHtml(it, archived, rowNoReply);
      const actHtml = actionBtnHtml(it, archived, rowNoReply);

      tableHtml += `<tr${rowClass ? ` class="${rowClass}"` : ''}>`
        + `<td class="zs-c-rank">${rankCell}</td>`
        + `<td class="zs-c-item">`
          + `<div class="zs-sku-head">${brandHtml}<span class="zs-sku-code">${p.escapeHtml(it.sku)}</span>${repeatBadge}</div>`
          + `<div class="zs-sku-desc">${desc}</div>`
          + coHtml
        + `</td>`
        + `<td class="zs-c-stock">${stockHtml}</td>`
        + `<td class="zs-c-status">${badgeHtml}</td>`
        + `<td class="zs-c-reply">${replyHtml}</td>`
        + `<td class="zs-c-act">${actHtml}</td>`
        + `</tr>`;

      const cardTone = archived
        ? 'zs-card--archived'
        : (rowNoReply
          ? 'zs-card--noreply'
          : (it.status === 'pending' ? 'zs-card--pending' : (isAutoFilled(it) ? 'zs-card--auto' : 'zs-card--replied')));
      cardsHtml += `<article class="zs-card ${cardTone}">`
        + `<div class="zs-card-top">`
          + `<div class="zs-sku-head">${showWeekInRank ? `<span class="zs-week-tag">${p.escapeHtml(it.week_label || '')}</span>` : `<span class="zs-rank-pill">#${it._rank || '—'}</span>`}${brandHtml}<span class="zs-sku-code">${p.escapeHtml(it.sku)}</span>${repeatBadge}</div>`
          + badgeHtml
        + `</div>`
        + `<div class="zs-sku-desc">${desc}</div>`
        + `<div class="zs-card-stock">${stockHtml}</div>`
        + coHtml
        + `<div class="zs-card-bottom"><div class="zs-card-reply">${replyHtml}</div><div>${actHtml}</div></div>`
        + `</article>`;
    });

    tableHtml += '</tbody></table>';
    $('zs_list').innerHTML = tableHtml;
    if (cardsWrap) cardsWrap.innerHTML = cardsHtml;

    // 一次過顯示最多 10 筆：≤10 筆完全展開不設捲軸
    const wrap = document.querySelector('#panel_zs .zs-table-wrap');
    const table = $('zs_list').querySelector('table.zs-table');
    if (wrap && table) {
      const rows = table.querySelectorAll('tbody tr');
      const headRow = table.querySelector('thead tr');
      let fit = headRow ? headRow.getBoundingClientRect().height : 0;
      for (let i = 0; i < rows.length && i < 10; i++) fit += rows[i].getBoundingClientRect().height;
      if (fit > 0) wrap.style.setProperty('--zs-fit', `${Math.ceil(fit) + 3}px`);
    }

    if (cc) cc.textContent = `顯示 ${filtered.length} / ${allItems.length} 筆（待回覆與自動套用自動排最前）`;

    const bindReplyButtons = (root) => {
      if (!root) return;
      root.querySelectorAll('[data-reply]').forEach((btn) => {
        btn.addEventListener('click', () => openReply(btn.dataset.reply));
      });
    };
    bindReplyButtons($('zs_list'));
    bindReplyButtons(cardsWrap);
  }

  /**
   * 快捷「帶入上次回覆」：將上一次上榜（前一筆同店同 SKU 記錄）的回覆內容填入目前欄位。
   * 只填入、不自動提交 — 店舖確認或修改後按「儲存回覆」才會生效。
   */
  function fillFromPrev(it, opts = {}) {
    const sel = $('reply_reason');
    const options = Array.from(sel.options || []);
    const match = options.find((o) => o.value === it.prev_reason_code) ||
      (it.prev_reason_label ? options.find((o) => o.textContent === it.prev_reason_label) : null);
    if (match) sel.value = match.value;
    $('reply_note').value = it.prev_reason_note || '';
    syncNoteRequirement();
    if (opts.silent) {
      const histEl = $('reply_history');
      if (histEl) {
        histEl.textContent += match
          ? ` 已自動帶入上週（${it.prev_week_label}）的回覆內容，請確認或修改後按「儲存回覆」。`
          : ' 上次回覆的原因選項已停用，請重新選擇最接近的原因。';
      }
      return Boolean(match);
    }
    const msg = match
      ? `已帶入上週（${it.prev_week_label}）的回覆內容：${it.prev_reason_label || match.textContent}`
        + `${it.prev_reason_note ? `／${it.prev_reason_note}` : ''}。請確認或修改後按「儲存回覆」，未儲存前不會生效。`
      : '上次回覆的原因選項現已停用，已帶入補充說明，請重新選擇最接近的原因。';
    p.showAlert($('reply_error'), 'info', p.escapeHtml(msg));
    return Boolean(match);
  }

  function setAutoNotice(text) {
    const el = $('reply_auto_notice');
    if (!el) return;
    el.hidden = !text;
    el.innerHTML = text || '';
  }

  function syncNoteRequirement() {
    const sel = $('reply_reason');
    const req = $('reply_note_req');
    if (!sel || !req) return;
    const code = String(sel.value || '');
    const found = reasons.find((r) => r.code === code);
    const val = code.toLowerCase();
    const text = sel.selectedOptions && sel.selectedOptions[0] ? sel.selectedOptions[0].textContent : '';
    const isRequired = found && typeof found.require_note === 'boolean'
      ? found.require_note
      : (val === 'other' || text.includes('其他'));
    req.textContent = isRequired ? `選擇「${text || '此原因'}」必須填寫補充說明` : '選填（建議簡述跟進動作）';
    req.classList.toggle('reply-note-req--warn', isRequired);
  }

  function renderReplySkuCard(it) {
    const card = $('reply_sku_card');
    if (!card) return;
    const desc = payloadVal(it, 'SKU Desc');
    const supply = String(payloadVal(it, 'Supply Source') || '').trim();
    const rp = String(payloadVal(it, 'RP Type') || '').trim();
    const safety = String(payloadVal(it, 'Safety Stock (現時)') || '').trim();
    const cm = String(payloadVal(it, 'Shop Stock Qty (CM)') || '').trim();
    const lm = String(payloadVal(it, 'Shop Stock Qty (LM)') || '').trim();
    const stock = cm || lm;
    const co = it && it.company;
    const sold = co && typeof co.sold_qty_p90d === 'number' ? co.sold_qty_p90d : null;
    const carry = co && typeof co.carry_shops === 'number' ? co.carry_shops : null;

    const metrics = [];
    if (stock || safety) {
      metrics.push(`<div class="reply-sku-metric"><div class="reply-sku-metric-k">本店${cm ? '現有存貨' : '存貨 (LM)'}</div><div class="reply-sku-metric-v">${stock ? `${p.escapeHtml(stock)} 件` : '—'}${safety ? ` <span class="hint">Safety ${p.escapeHtml(safety)}</span>` : ''}</div></div>`);
    }
    if (supply || rp) {
      metrics.push(`<div class="reply-sku-metric"><div class="reply-sku-metric-k">貨源與補貨</div><div class="reply-sku-metric-v" style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px">${supplyChipHtml(supply)}${rpChipHtml(rp)}</div></div>`);
    }
    if (sold !== null) {
      metrics.push(`<div class="reply-sku-metric"><div class="reply-sku-metric-k">其他店 90 日共售</div><div class="reply-sku-metric-v">${fmtNum(sold)} 件${carry !== null ? ` <span class="hint">(${fmtNum(carry)}間有貨)</span>` : ''}</div></div>`);
    }

    card.innerHTML = `<div class="reply-sku-desc">${p.escapeHtml(desc || it.sku)}</div>`
      + (metrics.length ? `<div class="reply-sku-grid">${metrics.join('')}</div>` : '');
  }

  function openReply(id) {
    const it = allItems.find((x) => x.id === id);
    if (!it) return;
    if (isArchivedBatch(currentBatch)) {
      p.showAlert($('list_error'), 'error', `「${p.escapeHtml(currentBatch.week_label)}」已封存，只供查閱，不能回覆。請切換到最新一週。`);
      return;
    }
    if (isNoReplyBatch(currentBatch) || it.reply_required === false) {
      const wkLabel = currentBatch?.week_label || it.week_label || '該週';
      p.showAlert($('list_error'), 'info', `「${p.escapeHtml(wkLabel)}」本週無須回覆，只供參考銷售；如要補充說明，請直接聯絡 RP Team。`);
      return;
    }
    if (!canEdit(it)) {
      p.showAlert($('list_error'), 'error', `此 SKU 已用完修改機會（可修改 ${Math.max(1, replyLimit(it) - 1)} 次），如需再更改請聯絡 RP Team`);
      return;
    }
    currentId = id;
    const n = editCount(it);
    const auto = isAutoFilled(it);
    const left = remainingEdits(it);
    const brand = payloadVal(it, 'Brand');

    const subEl = $('reply_sub');
    if (subEl) {
      subEl.textContent = [
        it.week_label || '',
        it._rank ? `Top 10 第 ${it._rank} 名` : '',
        brand,
      ].filter(Boolean).join(' · ');
    }
    $('reply_title').textContent = auto
      ? `確認／修改自動套用回覆 — ${it.sku}`
      : (n === 0 ? `回覆 SKU — ${it.sku}` : `修改回覆 — ${it.sku}`);

    renderReplySkuCard(it);

    const histEl = $('reply_history');
    const histBox = $('reply_history_box');
    const replacedBy = replacedByOther(it);
    let hasHistContent = false;
    if (histEl) {
      if (isRepeat(it) && it.prev_week_label) {
        const prevReason = it.prev_reason_label || (it.prev_status === 'replied' ? '已回覆' : '未回覆');
        const prevNote = it.prev_reason_note ? `（${it.prev_reason_note}）` : '';
        const warn = it.prev_status === 'pending'
          ? '上週未回覆，仍未改善，請今次務必跟進。'
          : '上週已回覆但今週再上榜，請檢視上次措施是否有效。';
        histEl.textContent = `此 SKU 第 ${repeatCount(it)} 次上榜。上週（${it.prev_week_label}）：${prevReason}${prevNote}。${warn}`;
        hasHistContent = true;
      } else {
        histEl.textContent = '';
      }
      if (replacedBy) {
        histEl.textContent += `${histEl.textContent ? ' ' : ''}原有回覆由「${replacedBy}」提交，你儲存後會取代它。`;
        hasHistContent = true;
      }
    }

    setAutoNotice(auto
      ? `<b>系統已自動套用上次回覆。</b>請確認內容是否仍適用；如不適用，請直接修改後按「儲存回覆」。你仍可修改 <b>${left}</b> 次。`
      : '');
    if (auto) hasHistContent = true;

    const canFillPrev = !auto && !!(isRepeat(it) && it.prev_week_label && it.prev_status === 'replied');
    const fillWrap = $('reply_fill_wrap');
    if (fillWrap) {
      fillWrap.hidden = !canFillPrev;
      if (canFillPrev) {
        const fillBtn = $('btn_fill_prev');
        fillBtn.textContent = `重設為上週回覆（${it.prev_week_label}）`;
        fillBtn.onclick = () => fillFromPrev(it);
        hasHistContent = true;
      }
    }
    if (histBox) histBox.hidden = !hasHistContent;

    const editsHint = $('reply_edits_hint');
    if (editsHint) {
      editsHint.textContent = n === 0
        ? '提交後仍可修改 1 次'
        : `儲存後剩餘修改次數：${Math.max(0, left - 1)} 次`;
    }

    $('reply_reason').value = it.reason_code || (reasons[0] && reasons[0].code) || '';
    $('reply_note').value = it.reason_note || '';
    if (!auto && it.status === 'pending' && canFillPrev) fillFromPrev(it, { silent: true });
    syncNoteRequirement();
    p.showAlert($('reply_error'), '', '');
    $('reply_dialog').showModal();
  }

  $('reply_reason').addEventListener('change', syncNoteRequirement);
  $('btn_reply_cancel').addEventListener('click', () => $('reply_dialog').close());
  $('btn_reply_save').addEventListener('click', async () => {
    const btn = $('btn_reply_save');
    btn.disabled = true;
    try {
      const data = await p.api(`/api/portal/zero-sales/items/${currentId}/reply`, {
        method: 'PUT',
        body: JSON.stringify({ reason_code: $('reply_reason').value, reason_note: $('reply_note').value }),
      });
      $('reply_dialog').close();
      await loadBatches(true);
      await loadList();
      if (window.portalNavBadges && typeof window.portalNavBadges.refresh === 'function') {
        window.portalNavBadges.refresh();
      }
      if (data && data.replaced_by) {
        p.showAlert($('list_error'), 'info', `已儲存，並取代「${p.escapeHtml(data.replaced_by)}」原有的回覆。`);
      }
    } catch (err) {
      if (err.status === 409 && (err.data?.code === 'BATCH_CLOSED' || err.data?.code === 'REPLY_NOT_REQUIRED')) {
        $('reply_dialog').close();
        await loadBatches(true);
        await loadList();
        p.showAlert($('list_error'), err.data?.code === 'REPLY_NOT_REQUIRED' ? 'info' : 'error', p.escapeHtml(err.message));
        return;
      }
      p.showAlert($('reply_error'), 'error', p.escapeHtml(err.message));
    } finally {
      btn.disabled = false;
    }
  });

  const guideBtn = $('btn_zs_guide');
  const guideDrawer = $('zs_guide_drawer');
  if (guideBtn && guideDrawer) {
    guideBtn.addEventListener('click', () => {
      const nextOpen = guideDrawer.hidden;
      guideDrawer.hidden = !nextOpen;
      guideBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
    });
  }

  $('btn_refresh').addEventListener('click', async () => {
    try { await loadBatches(true); await loadList(); } catch (err) { p.showAlert($('list_error'), 'error', p.escapeHtml(err.message)); }
  });

  if ($('btn_reset_filters')) {
    $('btn_reset_filters').addEventListener('click', () => {
      if ($('f_status')) $('f_status').value = '';
      if ($('f_only_wh')) $('f_only_wh').checked = false;
      if ($('f_search')) $('f_search').value = '';
      renderStatCards(isArchivedBatch(currentBatch), isNoReplyBatch(currentBatch));
      render();
    });
  }

  $('btn_export').addEventListener('click', async () => {
    const btn = $('btn_export');
    btn.disabled = true;
    try {
      const params = exportParams();
      const qs = params.toString() ? `?${params.toString()}` : '';
      const res = await fetch(`/api/portal/zero-sales/my/export${qs}`, { credentials: 'same-origin' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || '匯出失敗');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const match = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '');
      a.href = url;
      a.download = match ? match[1] : 'Zero_Sales_Export.xlsx';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      p.showAlert($('list_error'), 'error', p.escapeHtml(err.message));
    } finally {
      btn.disabled = false;
    }
  });

  $('f_status').addEventListener('change', () => {
    renderStatCards(isArchivedBatch(currentBatch), isNoReplyBatch(currentBatch));
    render();
  });
  if ($('f_only_wh')) {
    $('f_only_wh').addEventListener('change', () => {
      renderStatCards(isArchivedBatch(currentBatch), isNoReplyBatch(currentBatch));
      render();
    });
  }
  if ($('f_batch')) $('f_batch').addEventListener('change', () => $('btn_refresh').click());
  $('f_search').addEventListener('input', render);
  $('logout_link').addEventListener('click', (e) => { e.preventDefault(); p.logout(); });

  (async () => {
    let site;
    try {
      site = await p.ensureStoreSite();
    } catch { return; }
    currentSiteCode = site;
    $('store_header').textContent = `90日零銷售回覆 — ${site}`;
    document.dispatchEvent(new CustomEvent('portal:store-info', {
      detail: { site_code: site, shop: '' },
    }));
    try { window.portalNavBadges?.refresh?.(); } catch {}
    if (window.portalNavBadges && window.portalNavBadges.counts) {
      renderDesignatedBanner(Number(window.portalNavBadges.counts.designated_sku) || 0);
    }
    try {
      await loadReasons();
      await loadBatches();
      await loadList();
    } catch (err) {
      const msg = (err && err.message) || '載入零銷售資料失敗，請重新整理再試';
      p.showAlert($('list_error'), 'error', p.escapeHtml(msg));
      if ($('zs_list')) $('zs_list').innerHTML = `<div class="empty">${p.escapeHtml(msg)}</div>`;
      if ($('zs_cards')) $('zs_cards').innerHTML = '';
    }
  })();
})();
