/* Store Help Page — Interactive SVG Simulators (Safety × Auto-Replenishment & Zero-Sales Trend) */
(() => {
  const $ = (id) => document.getElementById(id);

  function initSafetyReplenishSimulator() {
    const valInp = $('hsim_ss_val');
    const dailyInp = $('hsim_ss_daily');
    const peakInp = $('hsim_ss_peak');
    const playBtn = $('hsim_ss_play');
    if (!valInp || !dailyInp || !peakInp) return;

    const PRESETS = {
      balanced: { ss: 8, daily: 4, peak: 1.5 },
      too_low: { ss: 2, daily: 4, peak: 1.8 },
      too_high: { ss: 34, daily: 3, peak: 1.2 },
      surge: { ss: 8, daily: 7, peak: 2.3 },
    };
    const PRESET_KEYS = ['balanced', 'too_low', 'too_high', 'surge'];
    let autoTimer = null;
    let autoIdx = 0;

    // Populate D1..D14 x-axis labels once
    const xaxis = $('hsim_ss_xaxis');
    if (xaxis) {
      let xhtml = '';
      for (let d = 1; d <= 14; d++) {
        const x = 54 + (d - 0.5) * 40;
        const isWk = d === 6 || d === 7 || d === 13 || d === 14;
        xhtml += `<text x="${x.toFixed(1)}" y="212" text-anchor="middle" font-size="9.5" font-weight="${isWk ? '800' : '600'}" fill="${isWk ? '#a16207' : '#475569'}">D${d}</text>`;
      }
      xaxis.innerHTML = xhtml;
    }

    const stopAutoplay = () => {
      if (autoTimer) {
        clearInterval(autoTimer);
        autoTimer = null;
      }
      if (playBtn) {
        playBtn.classList.remove('is-playing');
        playBtn.setAttribute('aria-pressed', 'false');
        playBtn.textContent = '▶ 自動輪播 4 大情境';
      }
    };

    const setActivePreset = (key) => {
      document.querySelectorAll('#hsim_ss_presets .hsim-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.ssPreset === key);
      });
    };

    const render = () => {
      const ss = Math.max(2, Math.min(40, Number(valInp.value) || 8));
      const daily = Math.max(1, Math.min(10, Number(dailyInp.value) || 4));
      const peak = Math.max(1.0, Math.min(2.5, Number(peakInp.value) || 1.5));

      $('hsim_ss_l_val').textContent = `${ss} 件`;
      $('hsim_ss_l_daily').textContent = `${daily} 件`;
      $('hsim_ss_l_peak').textContent = `${peak.toFixed(1)}×`;

      // Deterministic 14-day simulation (D001 -> Store 2-day lead time)
      const rop = ss + daily * 2;
      const orderUpTo = ss + daily * 4;
      let stock = orderUpTo;
      const arrivals = {}; // day -> qty
      let oosDays = 0;
      let ordersCount = 0;
      let sumStock = 0;
      const series = [];
      const delivPoints = [];
      const oosPoints = [];

      for (let d = 1; d <= 14; d++) {
        let delivered = false;
        if (arrivals[d]) {
          stock += arrivals[d];
          delivered = true;
        }
        const isWk = d === 6 || d === 7 || d === 13 || d === 14;
        const demand = Math.round(daily * (isWk ? peak : 1));
        stock = Math.max(0, stock - demand);
        if (stock === 0) oosDays += 1;
        sumStock += stock;

        // Calculate total in-transit
        let inTransit = 0;
        for (let k = d + 1; k <= 14; k++) {
          if (arrivals[k]) inTransit += arrivals[k];
        }
        if (stock + inTransit <= rop && d <= 12) {
          const qty = Math.max(daily * 2, orderUpTo - (stock + inTransit));
          arrivals[d + 2] = (arrivals[d + 2] || 0) + qty;
          ordersCount += 1;
        }

        series.push({ d, stock, delivered, oos: stock === 0 });
      }

      const avgStock = sumStock / 14;
      const avgDos = avgStock / daily;
      const maxY = Math.max(50, orderUpTo + 6, ...series.map((p) => p.stock + 4));

      $('hsim_ss_ymax').textContent = `${Math.round(maxY)} 件`;
      $('hsim_ss_ymid').textContent = `${Math.round(maxY / 2)} 件`;

      const yOf = (val) => 196 - (Math.max(0, Math.min(maxY, val)) / maxY) * 170;

      // Safety band & ROP line
      const ssTopY = yOf(ss);
      $('hsim_ss_band').setAttribute('y', ssTopY.toFixed(1));
      $('hsim_ss_band').setAttribute('height', (196 - ssTopY).toFixed(1));
      $('hsim_ss_band_top').setAttribute('y1', ssTopY.toFixed(1));
      $('hsim_ss_band_top').setAttribute('y2', ssTopY.toFixed(1));
      $('hsim_ss_band_lbl').setAttribute('y', Math.max(38, ssTopY - 4).toFixed(1));
      $('hsim_ss_band_lbl').textContent = `Safety 安全底線：${ss} 件`;

      const ropY = yOf(rop);
      $('hsim_ss_rop_line').setAttribute('y1', ropY.toFixed(1));
      $('hsim_ss_rop_line').setAttribute('y2', ropY.toFixed(1));
      $('hsim_ss_rop_lbl').setAttribute('y', Math.max(38, ropY - 4).toFixed(1));
      $('hsim_ss_rop_lbl').textContent = `觸發補貨線 ROP：${rop} 件`;

      // Polyline & markers
      const pts = [];
      series.forEach((p) => {
        const x = 54 + (p.d - 0.5) * 40;
        const y = yOf(p.stock);
        pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
        if (p.delivered) delivPoints.push({ x, y, d: p.d });
        if (p.oos) oosPoints.push({ x, y, d: p.d });
      });
      $('hsim_ss_line').setAttribute('points', pts.join(' '));

      const dg = $('hsim_ss_deliv_g');
      if (dg) {
        dg.innerHTML = delivPoints
          .map((pt) => `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="4.8" fill="#0e7490" stroke="#ffffff" stroke-width="1.5"/>`)
          .join('');
      }
      const og = $('hsim_ss_oos_g');
      if (og) {
        og.innerHTML = oosPoints
          .map((pt) => `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="5.5" fill="#dc2626" stroke="#ffffff" stroke-width="1.5"/>`)
          .join('');
      }

      // KPI Readouts & Safety Request Recommendation
      const kOos = $('hsim_ss_k_oos');
      const kDos = $('hsim_ss_k_dos');
      const kOrd = $('hsim_ss_k_ord');
      kOos.textContent = `${oosDays} 日`;
      kOos.setAttribute('fill', oosDays > 0 ? '#dc2626' : '#16a34a');
      kDos.textContent = `${avgDos.toFixed(1)} 日`;
      kDos.setAttribute('fill', avgDos > 8 ? '#d97706' : '#0e7490');
      kOrd.textContent = `${ordersCount} 次`;

      const stBg = $('hsim_ss_st_bg');
      const stTxt = $('hsim_ss_st_txt');
      const diag = $('hsim_ss_diag');
      diag.classList.remove('is-warn', 'is-bad');

      if (oosDays > 0) {
        stBg.setAttribute('fill', '#fee2e2');
        stBg.setAttribute('stroke', '#fca5a5');
        stTxt.setAttribute('fill', '#991b1b');
        stTxt.textContent = '🔴 缺貨預警：可申請調高';
        diag.classList.add('is-bad');
        diag.innerHTML = `<strong>Safety 申請建議：</strong>14 日內出現 <strong>${oosDays} 日缺貨斷層</strong>（多發生於週末高峰），反映目前 Safety（${ss} 件）不足以覆蓋 D001 兩日交期波動。若屬快流／重點吸客款，建議透過系統提交 <strong>「調高 Safety」申請</strong>並附上實測銷量。`;
      } else if (avgDos > 8.0) {
        stBg.setAttribute('fill', '#fef3c7');
        stBg.setAttribute('stroke', '#fcd34d');
        stTxt.setAttribute('fill', '#92400e');
        stTxt.textContent = '🟠 偏高積壓：建議申請調低';
        diag.classList.add('is-warn');
        diag.innerHTML = `<strong>Safety 申請建議：</strong>雖然零缺貨，但平均在店 DOS 達 <strong>${avgDos.toFixed(1)} 日</strong>（遠高於 D001 兩日配貨所需的 4–6 日），長期佔用後倉並拖低公司 GMROI。建議店舖主動提交 <strong>「調低 Safety」申請</strong>，將多餘庫存回倉或調往旺店。`;
      } else {
        stBg.setAttribute('fill', '#dcfce7');
        stBg.setAttribute('stroke', '#86efac');
        stTxt.setAttribute('fill', '#166534');
        stTxt.textContent = '🟢 水位健康：建議維持';
        // 唔可以寫死「貼合 4–6 日最佳區間」：預設平衡情境（Safety 8 件、日均 4 件）實際平均 DOS 約 3.4 日
        const dosNote = avgDos < 4
          ? '略低於 4–6 日最佳區間，庫存偏精簡，須留意突發需求'
          : (avgDos <= 6 ? '貼合 4–6 日最佳區間' : '略高於 4–6 日最佳區間，但仍屬可控');
        diag.innerHTML = `<strong>Safety 申請建議：</strong>設定能於 D001 兩日補貨周期內穩妥覆蓋週末高峰（0 日缺貨），平均在店 DOS 為 <strong>${avgDos.toFixed(1)} 日</strong>（${dosNote}），建議維持現有設定。`;
      }
    };

    const applyPreset = (key) => {
      const p = PRESETS[key];
      if (!p) return;
      valInp.value = String(p.ss);
      dailyInp.value = String(p.daily);
      peakInp.value = String(p.peak);
      setActivePreset(key);
      render();
    };

    $('hsim_ss_presets').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ss-preset]');
      if (!btn) return;
      stopAutoplay();
      applyPreset(btn.dataset.ssPreset);
    });

    [valInp, dailyInp, peakInp].forEach((el) => {
      el.addEventListener('input', () => {
        stopAutoplay();
        setActivePreset('');
        render();
      });
    });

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

    applyPreset('balanced');
  }

  function initZeroSalesImpactSimulator() {
    const pctInp = $('hsim_zs_pct');
    if (!pctInp) return;
    let mode = 'transfer';

    const render = () => {
      const pct = Math.max(0, Math.min(100, Number(pctInp.value) || 0));
      $('hsim_zs_pct_lbl').textContent = `${pct}%`;

      // 6-week projection starting from 18.5%
      const w1 = 18.5;
      const weeklyDelta = mode === 'transfer'
        ? -1.1 - (pct / 100) * 1.15
        : (mode === 'keep' ? -0.15 - (pct / 100) * 0.2 : 0.45);
      const vals = [];
      for (let i = 0; i < 6; i++) {
        const v = Math.max(5.5, Math.min(24.5, w1 + i * weeklyDelta));
        vals.push(Number(v.toFixed(1)));
      }

      const xOf = (i) => 64 + i * 90;
      const yOf = (v) => 24 + (25 - v) * 7.6;
      const linePts = vals.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`);
      const areaPts = [...linePts, `${xOf(5).toFixed(1)},176`, `${xOf(0).toFixed(1)},176`];

      const endVal = vals[5];
      const diff = endVal - w1;
      const isGood = endVal <= 14.0;
      const isBad = diff > 0;
      const col = isGood ? '#0e7490' : (isBad ? '#dc2626' : '#d97706');

      $('hsim_zs_line').setAttribute('points', linePts.join(' '));
      $('hsim_zs_line').setAttribute('stroke', col);
      $('hsim_zs_area').setAttribute('points', areaPts.join(' '));
      $('hsim_zs_area').setAttribute('fill', col);

      const dots = $('hsim_zs_dots');
      if (dots) {
        dots.innerHTML = vals
          .map((v, i) => {
            const cx = xOf(i).toFixed(1);
            const cy = yOf(v).toFixed(1);
            return `<circle cx="${cx}" cy="${cy}" r="4.5" fill="${col}" stroke="#ffffff" stroke-width="1.5"/>`
              + `<text x="${cx}" y="${(yOf(v) - 9).toFixed(1)}" text-anchor="middle" font-size="9" font-weight="800" fill="${col}">${v}%</text>`;
          })
          .join('');
      }

      $('hsim_zs_end').textContent = `${endVal.toFixed(1)}%`;
      $('hsim_zs_end').setAttribute('fill', col);
      const dTxt = $('hsim_zs_delta');
      if (diff <= 0) {
        dTxt.textContent = `▼ 下降 ${Math.abs(diff).toFixed(1)} 個百分點`;
        dTxt.setAttribute('fill', isGood ? '#16a34a' : '#d97706');
      } else {
        dTxt.textContent = `▲ 上升 ${diff.toFixed(1)} 個百分點`;
        dTxt.setAttribute('fill', '#dc2626');
      }

      const bBg = $('hsim_zs_badge_bg');
      const bTxt = $('hsim_zs_badge_txt');
      const diag = $('hsim_zs_diag');
      diag.classList.remove('is-warn', 'is-bad');
      if (isGood) {
        bBg.setAttribute('fill', '#dcfce7'); bBg.setAttribute('stroke', '#86efac');
        bTxt.setAttribute('fill', '#166534'); bTxt.textContent = '🟢 低於全公司平均';
        diag.innerHTML = `<strong>實務提示：</strong>於零銷售清單及時申報調撥或回倉（清理比例 ${pct}%），能實質將滯銷貨品移離本店，第 6 週不良存貨比率降至 <strong>${endVal.toFixed(1)}%</strong>，成功回落至全公司平均線（14%）以下。`;
      } else if (isBad) {
        bBg.setAttribute('fill', '#fee2e2'); bBg.setAttribute('stroke', '#fca5a5');
        bTxt.setAttribute('fill', '#991b1b'); bTxt.textContent = '🔴 持續惡化並累積沒回覆';
        diag.classList.add('is-bad');
        diag.innerHTML = '<strong>實務提示：</strong>若逾期未回覆且未有行動，90 日零銷售呆貨會繼續累積，第 6 週不良存貨佔比升至 <strong>' + endVal.toFixed(1) + '%</strong>，同時在「沒回覆次數」分頁留下未完成紀錄。';
      } else {
        bBg.setAttribute('fill', '#fef3c7'); bBg.setAttribute('stroke', '#fcd34d');
        bTxt.setAttribute('fill', '#92400e'); bTxt.textContent = '🟠 改善緩慢，仍高於平均';
        diag.classList.add('is-warn');
        diag.innerHTML = '<strong>實務提示：</strong>單純將補貨設定轉為 ND 不會即時減少店內現有存貨；須配合實際售出、跨店調撥或回倉，方能加快壓低不良存貨比率。';
      }
    };

    $('hsim_zs_presets').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-zs-mode]');
      if (!btn) return;
      mode = btn.dataset.zsMode || 'transfer';
      document.querySelectorAll('#hsim_zs_presets .hsim-btn').forEach((b) => b.classList.toggle('active', b === btn));
      render();
    });
    pctInp.addEventListener('input', render);
    render();
  }

  initSafetyReplenishSimulator();
  initZeroSalesImpactSimulator();
})();
