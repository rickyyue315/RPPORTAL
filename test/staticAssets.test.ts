import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string };
const app = createApp();

const HTML_PAGES = ['/', '/portal/', '/portal/om.html', '/portal/zero-sales.html', '/portal/store.html', '/portal/designated-sku.html'];
const VERSIONED_ASSETS = [
  '/portal/js/om.js',
  '/portal/js/om-designated-sku.js',
  '/portal/js/zero-sales.js',
  '/portal/js/designated-sku.js',
  '/portal/js/portal.js',
  '/portal/js/portal-tabs.js',
  '/portal/js/nav-badges.js',
  '/portal/js/dashboard.js',
  '/js/admin-designated-sku.js',
  '/js/chart-lite.js',
  '/js/chart-export.js',
  '/js/chart-zoom.js',
  '/css/chart-export.css',
  '/css/tokens.css',
  '/portal/css/portal.css',
  '/css/style.css',
  '/js/api.js',
  '/js/version.js',
];

describe('static asset freshness', () => {
  it.each(HTML_PAGES)('never lets browsers store HTML: %s', async (url) => {
    const res = await request(app).get(url);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
  });

  it.each(VERSIONED_ASSETS)('revalidates JS/CSS instead of always re-downloading it: %s', async (url) => {
    const res = await request(app).get(url);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('no-cache');
    expect(res.headers['cache-control']).not.toContain('no-store');
    expect(res.headers.etag).toBeTruthy();

    const revalidated = await request(app).get(url).set('If-None-Match', res.headers.etag);
    expect(revalidated.status).toBe(304);
    expect(revalidated.text).toBe('');
  });

  it('stamps every local JS/CSS reference with the release version', async () => {
    const res = await request(app).get('/portal/zero-sales.html');
    expect(res.status).toBe(200);
    expect(res.text).toContain(`/portal/css/portal.css?v=${version}`);
    expect(res.text).toContain(`/portal/js/zero-sales.js?v=${version}`);
    expect(res.text).toContain(`/js/version.js?v=${version}`);
    expect(res.text).not.toMatch(/(?:src|href)="\/[^"?]+\.(?:css|js)(?!\?v=)/);
  });

  it('keeps the store dashboard on the same page as zero-sales replies', async () => {
    const res = await request(app).get('/portal/zero-sales.html');
    expect(res.status).toBe(200);
    expect(res.text).toContain('id="panel_zs"');
    expect(res.text).toContain('id="panel_stock"');
    expect(res.text).toContain('/portal/js/portal-tabs.js?v=');
    expect(res.text).toContain('/portal/js/dashboard.js?v=');
    // 沒回覆次數：第三個分頁，與存貨走勢同一頁，數據同樣以登入店舖限定
    expect(res.text).toContain('id="panel_missed"');
    expect(res.text).toContain('id="tab_missed"');
    expect(res.text).toContain('/portal/js/reply-stats.js?v=');
    expect(res.text).toContain('id="miss_chart"');
    expect(res.text).toContain('id="miss_table"');
    const tabs = readFileSync(path.join(root, 'public', 'portal', 'js', 'portal-tabs.js'), 'utf8');
    // 分頁以 data-hash 描述，深連結不再寫死 tab_stock
    expect(tabs).toContain('data-hash');
    expect(tabs).toContain('data-tab');
    // 舊的獨立頁不應再出現在導覽，也不應再存在（單頁入口開放後從未對外通知）
    expect(res.text).not.toContain('href="/portal/dashboard.html"');
    const gone = await request(app).get('/portal/dashboard.html');
    expect(gone.status).toBe(404);
  });

  it('stamps the root page as well', async () => {    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.text).toContain(`/css/style.css?v=${version}`);
    expect(res.text).toContain(`/js/version.js?v=${version}`);
  });

  it('stamps a directory index page', async () => {
    const res = await request(app).get('/portal/');
    expect(res.status).toBe(200);
    expect(res.text).toContain(`/portal/js/portal.js?v=${version}`);
  });

  it('unifies RF SKU into the main trend chart and adds S27-style diagnostic charts', () => {
    const html = readFileSync(path.join(root, 'public', 'admin', 'index.html'), 'utf8');
    const script = readFileSync(path.join(root, 'public', 'js', 'admin-stock.js'), 'utf8');
    expect(html).toContain('id="panel-stock"');
    // 第一階段去重：已移除獨立 RF Dashboard 卡片與重複的 Top 15 不良÷SKU Carry
    expect(html).not.toContain('id="stk_rf_dashboard"');
    expect(html).not.toContain('id="stk_rf_chart"');
    expect(html).not.toContain('id="stk_ovscarry_top15"');
    // 核心趨勢圖合併 4 指標並保留 Top 15 RF SKU 摺疊明細
    expect(html).toContain('data-stk-trend-metric="ratio"');
    expect(html).toContain('data-stk-trend-metric="ovs_carry"');
    expect(html).toContain('data-stk-trend-metric="d_item"');
    expect(html).toContain('data-stk-trend-metric="rf_count"');
    expect(html).toContain('id="stk_rf_top15"');
    expect(html).toContain('>RF SKU</th>');
    // 第二階段：S27 風格雙欄診斷圖（四象限氣泡圖 + 3 層存貨健康結構堆疊圖）
    expect(html).toContain('id="stk_diag_row"');
    expect(html).toContain('id="stk_bubble_wrap"');
    expect(html).toContain('id="stk_health_wrap"');
    expect(script).toContain('renderDiagBubble');
    expect(script).toContain('renderDiagHealth');
    expect(script).toContain('total_rf_sku');
    expect(script).toContain('rf_sku_delta');
  });

  it('wires the latest-month MTD shop ranking in place of the grouped trend', () => {
    const html = readFileSync(path.join(root, 'public', 'admin', 'index.html'), 'utf8');
    const script = readFileSync(path.join(root, 'public', 'js', 'admin-stock.js'), 'utf8');
    expect(html).toContain('id="stk_group_dashboard"');
    expect(html).toContain('id="stk_mtd_section"');
    expect(html).toContain('data-stk-group-metric="sku"');
    // 口徑與視圖切換共用同一套 pill 樣式，避免兩個控件一高一低
    expect(html).toContain('class="seg-switch stk-mtd-metric"');
    expect(script).toContain("b.classList.toggle('is-active', active)");
    // 舊分組小圖已移除，MTD 排名直接成為卡面內容
    expect(html).not.toContain('id="stk_group_chart"');
    expect(html).not.toContain('data-stk-group-dim');
    expect(script).not.toContain('renderGroupChart');
    expect(script).not.toContain('group_trend');
    expect(script).toContain('ovs_carry_ratio');
    // MTD 每店排名：要有獨立容器、店名欄及載入函式
    expect(html).toContain('id="stk_mtd_rank"');
    expect(html).toContain('id="stk_mtd_title"');
    // 佔比趨勢可自選店舖（全公司 / 單店）
    expect(html).toContain('id="stk_chart_store"');
    expect(script).toContain('loadChartStoreView');
    expect(script).toContain('/api/admin/stock/stores/');
    expect(script).toContain('renderMtdRanking');
    expect(script).toContain('loadMtdWeek');
    expect(script).toContain('店舖名稱');
    // MTD「店舖佔比」視圖：按 Shop Nature 分組的柱狀排名，與排行榜共用同一期快照
    expect(html).toContain('id="stk_mtd_share"');
    expect(html).toContain('id="stk_mtd_switch"');
    expect(html).toContain('data-stk-mtd-view="rank"');
    expect(html).toContain('data-stk-mtd-view="share"');
    expect(script).toContain('renderMtdShare');
    expect(script).toContain('stk-share-col');
    expect(script).toContain('natureGroupKey');
    // OM 綜合排名：第三個 MTD 視圖，按 OM 加總轄下店舖分子／分母後排名
    expect(html).toContain('data-stk-mtd-view="om"');
    expect(html).toContain('id="stk_mtd_om"');
    expect(html).toContain('id="stk_om_body"');
    expect(html).toContain('id="stk_om_scope"');
    expect(script).toContain('renderMtdOm');
    expect(script).toContain('data-stk-om-share');
    expect(script).toContain('Σ轄下所有店舖分子');
    // OM 名旁同時顯示新店及遊客／混合／民生店數
    expect(script).toContain('MTD_OM_NATURE_META');
    expect(script).toContain('natureCounts');
    // 分區篩選：全部／民生區／混合區／遊客區，預設全部
    expect(html).toContain('id="stk_share_nature"');
    expect(html).toContain('id="stk_share_body"');
    expect(html).toContain('data-stk-share-nature="all"');
    expect(html).toContain('data-stk-share-nature="local"');
    expect(html).toContain('data-stk-share-nature="mix"');
    expect(html).toContain('data-stk-share-nature="tourist"');
    expect(script).toContain('applyShareNature');
    // 店舖佔比 OM 篩選：與排行榜的 OM 下拉獨立，選項由該期資料自動產生
    expect(html).toContain('id="stk_share_om"');
    expect(html).toContain('全部 OM');
    expect(script).toContain('syncShareOmOptions');
    expect(script).toContain('filterRankRows');
    expect(script).toContain('shareOm');
    // OM 式整合：三組 Nature 並排在同一張圖，外層橫向滑動（不再分開三張卡）
    expect(script).toContain('class="stk-share" role="region"');
    expect(script).toContain('橫向滑動睇全部店舖');
    expect(script).toContain('stk-share-summary');
    expect(script).toContain('Σ分子 ÷ Σ分母，不是各店平均');
    const adminCss = readFileSync(path.join(root, 'public', 'css', 'admin.css'), 'utf8');
    expect(adminCss).toContain('.stk-share-summary');
    expect(adminCss).toContain('flex-wrap: nowrap');
    expect(adminCss).toContain('scrollbar-width: thin');
    // 分區 pill 與 OM 下拉同高，避免一高一低
    expect(adminCss).toContain('.stk-share-filter .seg-switch-btn { align-self: stretch; }');
    expect(adminCss).toContain('height: 38px;');
    expect(adminCss).toContain('#stk_share_export .cx-btn');
    expect(adminCss).toContain('.stk-om-table');
    expect(adminCss).toContain('.stk-om-metric.is-current');
    // 排行榜篩選：OM／Shop Nature（預設全部）；表格本體要獨立容器，否則重畫會洗掉篩選列
    expect(html).toContain('id="stk_mtd_rank_body"');
    expect(html).toContain('id="stk_rank_om"');
    expect(html).toContain('id="stk_rank_nature"');
    expect(html).toContain('id="stk_rank_scope"');
    expect(script).toContain('filterRankRows');
    expect(script).toContain('syncRankOmOptions');
    // 排行榜與 OM 綜合排名一致：一行同時列出兩個口徑及各自名次
    expect(script).toContain("label: '不良 SKU 佔比'");
    expect(script).toContain("label: '不良存貨值佔比'");
    expect(script).toContain('assignRanks(defs.sku)');
    expect(script).toContain('assignRanks(defs.value)');
    expect(adminCss).toContain('.stk-mtd-table thead th.is-current');
    expect(adminCss).toContain('min-width: 1060px');
    // 每店明細表預設收起，可由 MTD／RF 排名或批次「明細」自動展開；卡頂 Top 15 已移除
    expect(html).toContain('id="stk_detail_details"');
    expect(html).not.toContain('id="stk_top15"');
    expect(script).toContain('openWeekDetail');
    expect(adminCss).toContain('.stk-detail-details');
    // MTD 排行榜 Excel 匯出（全部符合篩選店舖）
    expect(html).toContain('id="btn_stk_mtd_export"');
    expect(script).toContain('downloadMtdExport');
    expect(script).toContain('/api/admin/stock/mtd/export');
  });

  it('wires chart export on every dashboard chart card', () => {
    const adminHtml = readFileSync(path.join(root, 'public', 'admin', 'index.html'), 'utf8');
    const adminScript = readFileSync(path.join(root, 'public', 'js', 'admin-stock.js'), 'utf8');
    const omHtml = readFileSync(path.join(root, 'public', 'portal', 'om.html'), 'utf8');
    const omScript = readFileSync(path.join(root, 'public', 'portal', 'js', 'om.js'), 'utf8');
    const storeHtml = readFileSync(path.join(root, 'public', 'portal', 'zero-sales.html'), 'utf8');
    const storeScript = readFileSync(path.join(root, 'public', 'portal', 'js', 'dashboard.js'), 'utf8');

    // 後台：店舖佔比棒圖、核心指標趨勢線圖、四象限氣泡圖、3 層健康結構圖
    expect(adminHtml).toContain('/js/chart-export.js');
    expect(adminHtml).toContain('/js/chart-zoom.js');
    expect(adminHtml).toContain('/css/chart-export.css');
    expect(adminHtml).toContain('id="stk_share_export"');
    expect(adminHtml).toContain('id="stk_trend_export"');
    expect(adminHtml).toContain('id="stk_bubble_export"');
    expect(adminHtml).toContain('id="stk_health_export"');
    expect(adminScript).toContain("cx.mount('stk_share_export'");
    expect(adminScript).toContain("cx.mount('stk_trend_export'");
    expect(adminScript).toContain("cx.mount('stk_bubble_export'");
    expect(adminScript).toContain("cx.mount('stk_health_export'");
    expect(adminScript).toContain('dataTable: true');
    expect(adminScript).toContain("cz.mount('stk_share_export'");
    expect(adminScript).toContain("cz.mount('stk_trend_export'");
    expect(adminScript).toContain("cz.mount('stk_bubble_export'");
    expect(adminScript).toContain("cz.mount('stk_health_export'");

    // OM：存貨走勢 + 管轄店舖排名
    expect(omHtml).toContain('/js/chart-export.js');
    expect(omHtml).toContain('/js/chart-zoom.js');
    expect(omHtml).toContain('id="om_stock_export"');
    expect(omHtml).toContain('id="om_share_export"');
    expect(omScript).toContain("cx.mount('om_stock_export'");
    expect(omScript).toContain("cx.mount('om_share_export'");
    expect(omScript).toContain('dataTable: true');
    expect(omScript).toContain("cz.mount('om_stock_export'");
    expect(omScript).toContain("cz.mount('om_share_export'");

    // 店舖端：每週存貨走勢
    expect(storeHtml).toContain('/js/chart-export.js');
    expect(storeHtml).toContain('/js/chart-zoom.js');
    expect(storeHtml).toContain('id="dash_chart_export"');
    expect(storeScript).toContain("ChartExport.mount('dash_chart_export'");
    expect(storeScript).toContain("ChartZoom.mount('dash_chart_export'");
    expect(storeScript).toContain('dataTable: true');

    // 線圖匯出／畫面數據表：逐期日期 + 每條線數值
    const exportScript = readFileSync(path.join(root, 'public', 'js', 'chart-export.js'), 'utf8');
    expect(exportScript).toContain('lineTableModel');
    expect(exportScript).toContain('buildTableSvg');
    expect(exportScript).toContain('數據明細');
    expect(exportScript).toContain('cx-data-details');
  });

  it('佔比趨勢可放大波動（Y 軸非 0 起點，但一定要在圖上標明）', () => {
    const adminHtml = readFileSync(path.join(root, 'public', 'admin', 'index.html'), 'utf8');
    const adminScript = readFileSync(path.join(root, 'public', 'js', 'admin-stock.js'), 'utf8');
    const chartLite = readFileSync(path.join(root, 'public', 'js', 'chart-lite.js'), 'utf8');

    expect(adminHtml).toContain('id="btn_stk_zoom_y"');
    expect(adminHtml).toContain('放大波動');
    expect(adminScript).toContain("ndrf_admin_stock_trend_zoom_y");
    expect(adminScript).toContain('function trendYRange');
    // 全公司與單店兩條線都要套用，否則切換店舖就回到壓扁的圖
    expect(adminScript).toContain('...yRange');
    // 非 0 起點必須講明（圖內 SVG 及卡片註解各一次），不能靜靜誤導
    expect(chartLite).toContain('Y 軸由');
    expect(adminScript).toContain('不是 0 起點');
  });

  it('核心指標趨勢把 % 與數值合併同圖顯示（不拆開切換），並啟用智慧全顯示標籤', () => {
    const adminHtml = readFileSync(path.join(root, 'public', 'admin', 'index.html'), 'utf8');
    const adminScript = readFileSync(path.join(root, 'public', 'js', 'admin-stock.js'), 'utf8');
    const storeScript = readFileSync(path.join(root, 'public', 'portal', 'js', 'dashboard.js'), 'utf8');
    const chartLite = readFileSync(path.join(root, 'public', 'js', 'chart-lite.js'), 'utf8');

    expect(adminHtml).not.toContain('id="stk_trend_unit"');
    expect(adminScript).toContain('companySubLabel');
    expect(adminScript).toContain('smartLabels: true');
    expect(storeScript).toContain('subLabel:');
    expect(storeScript).toContain('smartLabels: true');
    expect(chartLite).toContain('function placeValueLabels');
  });

  it('存貨 Dashboard 加「90日0銷售」分頁（手動入數，不可用 I14 推算）', () => {
    const html = readFileSync(path.join(root, 'public', 'admin', 'index.html'), 'utf8');
    const script = readFileSync(path.join(root, 'public', 'js', 'admin-zero90.js'), 'utf8');

    // pill 分頁：兩個 view 都要存在，原有存貨卡要包在 stk_view_stock 內
    expect(html).toContain('id="stk_view_switch"');
    expect(html).toContain('data-stk-view="stock"');
    expect(html).toContain('data-stk-view="zero90"');
    expect(html).toContain('id="stk_view_stock"');
    expect(html).toContain('id="stk_view_zero90"');
    expect(html).toContain('</div><!-- /stk_view_stock -->');
    expect(html).toContain('</div><!-- /stk_view_zero90 -->');
    expect(html.indexOf('id="stk_view_stock"')).toBeLessThan(html.indexOf('id="stk_root"'));

    // 新 view 的 KPI、走勢、入數表單、明細
    expect(html).toContain('id="z90_kpi"');
    expect(html).toContain('id="z90_metric"');
    expect(html).toContain('data-z90-metric="share"');
    expect(html).toContain('id="z90_split"');
    expect(html).toContain('id="z90_range"');
    expect(html).toContain('data-z90-months="1"');
    expect(html).toContain('data-z90-months="12"');
    expect(html).toContain('id="z90_chart"');
    // 每個數據點要直接標數字；期間切換 1／3／6／12 個月，偏好要記住
    expect(script).toContain('valueLabels: true');
    expect(script).toContain('labelSpacing');
    expect(script).toContain('ndrf_admin_z90_months');
    // 雙軸對照：左軸 SKU（綠）、右軸存貨量（藍），兩軸各自縮放
    expect(html).toContain('data-z90-metric="dual"');
    expect(script).toContain("axis: 'right'");
    expect(script).toContain('y2Format');
    expect(script).toContain('期內變化');
    const chartLiteScript = readFileSync(path.join(root, 'public', 'js', 'chart-lite.js'), 'utf8');
    expect(chartLiteScript).toContain("axis: spec.axis === 'right' ? 'right' : 'left'");
    expect(chartLiteScript).toContain('y2Min / y2Max');
    // 圖頂一行黑色店數：期數多時只在變動期標示，tooltip 仍然逐期有值
    expect(chartLiteScript).toContain('topLabels');
    expect(script).toContain("label: '店舖數'");
    expect(script).toContain('function shopTopPoints');
    expect(script).toContain('圖頂數字＝店舖數');
    // 圖例色條要用 background 上色（顏色來自 markup 的 inline background）。
    // 曾用 border-top + var(--brand)：inline background 在 height:0 完全睇唔到，
    // 結果所有圖例都是品牌藍，跟線色（粉紅／綠）對不上——用戶回報過一次。
    const adminCss = readFileSync(path.join(root, 'public', 'css', 'admin.css'), 'utf8');
    expect(adminCss).not.toContain('border-top: 3px solid var(--brand)');
    expect(adminCss).toMatch(/\.stk-legend-item i \{[^}]*height: 3px;[^}]*background: var\(--brand\)/);
    // Excel 貼上：6 欄（可連表頭）→ 自動填四格，並核對兩個總數
    const pasteScript = readFileSync(path.join(root, 'public', 'js', 'z90-paste.js'), 'utf8');
    expect(html).toContain('id="z90_paste"');
    expect(html).toContain('id="btn_z90_paste"');
    expect(html).toContain('/js/z90-paste.js');
    expect(script).toContain('globalThis.Z90Paste');
    expect(pasteScript).toContain('SKU 總數對唔上');
    expect(pasteScript).toContain('存貨量總數對唔上');
    expect(script).toContain("addEventListener('paste'");
    expect(html).toContain('id="z90_makeup_sku"');
    expect(html).toContain('id="z90_non_qty"');
    expect(html).toContain('id="z90_table_body"');
    expect(html).toContain('/js/admin-zero90.js');

    // 接口與衍生數字（總數由伺服器相加，前端不可自己寫死口徑）
    expect(script).toContain('/api/admin/stock/zero90/summary');
    expect(script).toContain('/api/admin/stock/zero90/export');
    expect(script).toContain('makeup_qty_cm');
    expect(script).toContain('non_makeup_sku');
    expect(script).toContain('ndrf_admin_stock_view');
    // 非 0 起點的 Y 軸必須在圖上／註解標明（與存貨趨勢同一規矩）
    expect(script).toContain('不是 0 起點');
    // 口徑要寫明同 I14 唔可以互相推算
    expect(html).toContain('不是</b> I14');
  });

  it('wires the designated SKU reply page, admin tab and direct link', () => {
    const page = readFileSync(path.join(root, 'public', 'portal', 'designated-sku.html'), 'utf8');
    const storeScript = readFileSync(path.join(root, 'public', 'portal', 'js', 'designated-sku.js'), 'utf8');
    const adminHtml = readFileSync(path.join(root, 'public', 'admin', 'index.html'), 'utf8');
    const adminScript = readFileSync(path.join(root, 'public', 'js', 'admin-designated-sku.js'), 'utf8');

    // 店舖端：一個事項多個 SKU + 直 link
    expect(page).toContain('id="ds_reply_dialog"');
    expect(page).toContain('id="ds_sku_sections"');
    expect(page).toContain('/portal/js/designated-sku.js');
    expect(storeScript).toContain("get('matter')");
    expect(storeScript).toContain('/api/portal/designated-sku/matters/');
    expect(storeScript).toContain('no_transfer');

    // 後台：新分頁 + 上載欄位（預留欄位可空白）
    expect(adminHtml).toContain('data-tab="designated-sku"');
    expect(adminHtml).toContain('id="panel-designated-sku"');
    expect(adminHtml).toContain('id="dsku_subject"');
    expect(adminHtml).toContain('id="dsku_due_at"');
    expect(adminHtml).toContain('id="dsku_manual_body"');
    expect(adminScript).toContain('__dskuRefresh');
    expect(adminScript).toContain('matters/');
    expect(adminScript).toContain('?matter=');
    expect(adminScript).toContain('designated-sku/export');
    // 管理員代店舖回覆：明細行有「代回覆 / 編輯回覆」，彈窗可改年期
    expect(adminScript).toContain('dsku_edit_reply_overlay');
    expect(adminScript).toContain('代回覆');

    // 回覆自定欄位（每批次不同，上限 10）：批次定義 → 店舖端動態表單 → 後台欄位編輯
    const portalCss = readFileSync(path.join(root, 'public', 'portal', 'css', 'portal.css'), 'utf8');
    expect(storeScript).toContain('ds-cf-input');
    expect(storeScript).toContain('reply_fields');
    expect(storeScript).toContain('reply_scope');
    expect(portalCss).toContain('.ds-cf-grid');
    expect(adminHtml).toContain('id="dsku_fields_overlay"');
    expect(adminHtml).toContain('id="dsku_reply_mode"');
    expect(adminScript).toContain('/reply-fields');
    expect(adminScript).toContain('dsku-cf-input');
    const omScript = readFileSync(path.join(root, 'public', 'portal', 'js', 'om-designated-sku.js'), 'utf8');
    expect(omScript).toContain('ds-cf-input');

    // CSRF：aFetch 一定要真正送出 x-csrf-token header（曾漏傳 headers，整個分頁寫入 403）
    expect(adminScript).toContain("'x-csrf-token': token");
    expect(adminScript).toMatch(/fetch\(url, \{ \.\.\.opts, headers, credentials/);
    // 事項類型可自由輸入（曾只有一個選項）
    expect(adminHtml).toContain('list="dsku_matter_type_options"');
    expect(adminScript).toContain('matterTypeValue()');
  });

  it('wires the all-history per-store no-reply count with Excel and JPG export', () => {
    const html = readFileSync(path.join(root, 'public', 'admin', 'index.html'), 'utf8');
    const script = readFileSync(path.join(root, 'public', 'js', 'admin-zero-sales.js'), 'utf8');
    const service = readFileSync(path.join(root, 'src', 'services', 'zeroSales.ts'), 'utf8');
    const lib = readFileSync(path.join(root, 'src', 'lib', 'zeroSales.ts'), 'utf8');

    // 卡片、篩選、匯出按鈕（Excel／JPG 各一，不可共用同一個 id）
    expect(html).toContain('id="zs_noreply_card"');
    expect(html).toContain('id="zsnr_body"');
    expect(html).toContain('id="zsnr_min"');
    expect(html).toContain('id="btn_zsnr_export_excel"');
    expect(html).toContain('id="btn_zsnr_export_jpg"');
    expect(html).toContain('href="#zs_noreply_card"');

    // 全歷史（不設 52 週）＋ 分開完全／部分沒回覆
    expect(service).toContain('getZeroSalesNoReplyByStore');
    expect(service).toContain('missed_full_weeks');
    expect(service).toContain('missed_partial_weeks');
    expect(service).toContain('filterZeroSalesNoReplyRows');
    // 無須回覆週次、未封存最新週不可計次數
    expect(service).toContain('if (!batch || !batch.required) continue;');

    expect(script).toContain('loadNoReplyStores');
    expect(script).toContain('/api/admin/zero-sales/no-reply-stores/export');
    expect(script).toContain('downloadNoReplyJpg');
    expect(script).toContain('svgToJpegBlob');
    // 生產站 CSP 的 img-src 沒有 blob:（只有 'self' data: CDN），用 Blob URL 會令 JPG 匯出失敗
    expect(script).toContain('data:image/svg+xml;charset=utf-8,');
    expect(script).not.toContain('createObjectURL(new Blob');
    // 圖片用專用 SVG 繪製器（DOM→SVG 對 12 欄表格會疊字）
    expect(html).toContain('/js/zsnr-svg.js');
    const svgScript = readFileSync(path.join(root, 'public', 'js', 'zsnr-svg.js'), 'utf8');
    expect(svgScript).toContain('ZsnrSvg');
    expect(svgScript).toContain("label: '沒回覆次數'");
    expect(svgScript).toContain('完全／部分');

    expect(lib).toContain('buildZeroSalesNoReplyExportBuffer');
    expect(lib).toContain("'沒回覆次數'");
  });

  it('keeps the admin tabs consolidated (匯出批次 → 匯出, 帳戶／審批 → 系統)', () => {
    const html = readFileSync(path.join(root, 'public', 'admin', 'index.html'), 'utf8');
    const ui = readFileSync(path.join(root, 'public', 'js', 'admin-ui.js'), 'utf8');
    const script = readFileSync(path.join(root, 'public', 'js', 'admin.js'), 'utf8');

    const nav = html.slice(html.indexOf('id="admin_nav_links"'), html.indexOf('id="nav_refresh_note"'));
    const tabs = [...nav.matchAll(/data-tab="([^"]+)"/g)].map((m) => m[1]);
    expect(tabs).toEqual(['overview', 'list', 'export', 'zero-sales', 'stock', 'designated-sku', 's27', 'system']);

    // 舊的分頁殼不應再存在，但舊連結要靠 alias 仍然可用
    expect(html).not.toContain('id="panel-batches"');
    expect(html).not.toContain('id="panel-accounts"');
    expect(html).not.toContain('id="panel-review"');

    // 合併後的內容仍在，並有頁內分組導覽
    for (const anchor of ['sec-batches', 'sec-accounts', 'sec-review', 'sec-notice', 'sec-tools']) {
      expect(html).toContain(`id="${anchor}"`);
      expect(html).toContain(`data-subnav-target="${anchor}"`);
    }

    // 每個分頁只保留一個 panel，且與導航一一對應
    const panels = [...html.matchAll(/data-tab-panel="([^"]+)"/g)].map((m) => m[1]);
    expect(panels.sort()).toEqual([...tabs].sort());

    expect(ui).toContain('TAB_ALIAS');
    expect(ui).toContain("batches: { tab: 'export', anchor: 'sec-batches' }");
    expect(ui).toContain("accounts: { tab: 'system', anchor: 'sec-accounts' }");
    expect(ui).toContain("review: { tab: 'system', anchor: 'sec-review' }");

    // 系統分頁的懶載入區塊照舊逐個載入（切分頁不會一次過打 6 個 API）
    expect(html).toContain('data-lazy-section="portal-users"');
    expect(html).toContain('data-lazy-section="sku-master"');
    expect(html).toContain('data-lazy-section="stores"');
    expect(script).toContain("tab === 'export'");
    expect(script).not.toContain("tab === 'batches'");
  });

  it('wires the database backup panel to backup_runs and the bucket download', () => {
    const html = readFileSync(path.join(root, 'public', 'admin', 'index.html'), 'utf8');
    const script = readFileSync(path.join(root, 'public', 'js', 'admin.js'), 'utf8');
    const adminCss = readFileSync(path.join(root, 'public', 'css', 'admin.css'), 'utf8');

    expect(html).toContain('data-lazy-section="backup"');
    expect(html).toContain('id="btn_backup_download"');
    expect(html).toContain('id="backup_runs_body"');
    expect(script).toContain('backup: loadBackupStatus');
    expect(script).toContain("'/api/admin/backup/status'");
    expect(script).toContain("'/api/admin/backup/latest'");
    // 「延遲」需要自己的黃色 badge，否則 .status-badge 只有藍／紅兩種
    expect(adminCss).toContain('.status-badge.warn');
  });

  it('ships the backup cron service definition', () => {
    const dockerfile = readFileSync(path.join(root, 'Dockerfile.backup'), 'utf8');
    const backupScript = readFileSync(path.join(root, 'scripts', 'backup.sh'), 'utf8');

    // pg_dump 版本必須 >= 伺服器（18），所以基底一定要 postgres:18-*
    expect(dockerfile).toContain('FROM postgres:18-alpine');
    expect(dockerfile).toContain('ENTRYPOINT []');
    expect(backupScript).toContain('pg_dump --format=custom');
    expect(backupScript).toContain("status = 'success'");
    expect(backupScript).toContain('--min-age');
  });

  it('wires the OM portal login, reply and stock views', () => {
    const page = readFileSync(path.join(root, 'public', 'portal', 'om.html'), 'utf8');
    const script = readFileSync(path.join(root, 'public', 'portal', 'js', 'om.js'), 'utf8');
    const dskuScript = readFileSync(path.join(root, 'public', 'portal', 'js', 'om-designated-sku.js'), 'utf8');
    const portalCss = readFileSync(path.join(root, 'public', 'portal', 'css', 'portal.css'), 'utf8');
    expect(page).toContain('id="om_login_form"');
    expect(page).toContain('id="panel_om_overview"');
    expect(page).toContain('id="panel_om_zero"');
    expect(page).toContain('id="panel_om_dsku"');
    expect(page).toContain('id="panel_om_stock"');
    // 兩個走勢圖已合併成一張卡，用按鈕切換口徑（不再是 om_sku_chart 獨立卡）
    expect(page).toContain('id="om_stock_metric"');
    expect(page).toContain('data-om-stock-metric="value"');
    expect(page).toContain('data-om-stock-metric="sku"');
    expect(page).not.toContain('id="om_sku_chart"');
    // 管轄店舖不良佔比排名（只列自己 OM 的店）
    expect(page).toContain('id="om_share_chart"');
    expect(script).toContain('renderOmShare');
    expect(script).toContain('data-om-stock-metric');
    expect(script).toContain('setStockMetric');
    // 手機／平板（CSS ≤900px）不出直排柱底店名，改為「一行一店」清單：
    // 直排店名只有 22px 闊，中文會疊字，睇唔到係邊間店
    expect(script).toContain('om-share-rows');
    expect(script).toContain('om-share-row-shop');
    expect(portalCss).toContain('.om-share-rows { display: none; }');
    expect(portalCss).toContain('.om-share-bars { display: none; }');
    expect(portalCss).toContain('.om-share-rows { display: block; }');
    // 同一月份有月結時，週更點只留 tooltip、不畫數值標籤；月結後未有新月結的週更照標
    expect(script).toContain('weeklyLabelVisibility');
    expect(script).toContain('showLabel');
    // 選店舖時三線：所選店舖（綠）、OM 合計（藍）、全公司（虛線）；legend 加權 tooltip
    expect(page).toContain('id="om_stock_legend_store"');
    expect(page).toContain('Σ分子 ÷ Σ分母，不是各店平均');
    expect(script).toContain('omSeries');
    expect(script).toContain('labelSeries: isStore ? [0, 1] : undefined');
    expect(page).toContain('不良 SKU / Carry SKU');
    expect(page).toContain('/portal/js/om.js');
    expect(page).toContain('/portal/js/om-designated-sku.js');
    expect(script).toContain('/api/portal/om/zero-sales/items/');
    expect(script).toContain('/api/portal/om/stock');
    expect(dskuScript).toContain('/api/portal/om/designated-sku/matters/');
    expect(dskuScript).toContain('OM 代覆');
  });

  it('keeps the store navigation identical on every store page', () => {
    const pages = [
      'portal/zero-sales.html',
      'portal/designated-sku.html',
      'portal/store.html',
      'urgent.html',
      'sales.html',
      'return.html',
      'lookup.html',
      'help.html',
    ];
    const navOf = (page: string): string[] => {
      const html = readFileSync(path.join(root, 'public', page), 'utf8');
      const block = /<nav aria-label="主要導覽">([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? '';
      return [...block.matchAll(/<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)]
        .map(([, href, inner]) => `${href} :: ${inner.replace(/<[^>]+>/g, '').trim()}`);
    };
    const base = navOf('portal/zero-sales.html');
    expect(base).toContain('/portal/designated-sku.html :: 指定SKU回覆');
    for (const page of pages.slice(1)) {
      // 站內所有店舖頁共用同一組導覽，只換 active；新增功能時要一次過改齊
      expect(navOf(page), page).toEqual(base);
    }
  });

  // 徽章只屬提示：每個店舖頁面（包括公開頁）都要有，否則店舖轉頁就漏做
  it('shows the same pending-count badges on every store page', () => {
    const pages = [
      'portal/zero-sales.html',
      'portal/designated-sku.html',
      'portal/store.html',
      'urgent.html',
      'sales.html',
      'return.html',
      'lookup.html',
      'help.html',
    ];
    for (const page of pages) {
      const html = readFileSync(path.join(root, 'public', page), 'utf8');
      expect(html, page).toContain('/portal/js/nav-badges.js');
    }

    const script = readFileSync(path.join(root, 'public/portal/js/nav-badges.js'), 'utf8');
    // 一次過取兩個數字；0 不出現；9 以上收斂成 9+
    expect(script).toContain('/api/portal/nav-badges');
    expect(script).toContain("n > 9 ? '9+' : String(n)");
    // 目前所在頁面不顯示（列表就在下面）
    expect(script).toContain("link.getAttribute('aria-current') === 'page'");
    // 未登入（公開頁面的訪客）不可被彈去登入頁
    expect(script).not.toMatch(/window\.location\.(href|replace)/);
    // 結果要廣播，讓頁面自己的橫幅重用同一份數字（避免重複打 API）
    expect(script).toContain("'portal:nav-badges'");

    // 公開頁面只載入 style.css，徽章樣式必須放在那裡才會生效
    const style = readFileSync(path.join(root, 'public/css/style.css'), 'utf8');
    expect(style).toMatch(/\.nav-badge\s*\{/);
    const portalCss = readFileSync(path.join(root, 'public/portal/css/portal.css'), 'utf8');
    expect(portalCss).not.toMatch(/\.nav-badge\s*\{/);
  });

  // 全站 CSRF 是雙重提交：POST 一定要帶 x-csrf-token。共用登入閘曾經完全
  // 冇帶，店舖在零銷售／退貨等頁面登入時永遠 403「CSRF token 無效」。
  it('sends the CSRF token from the shared login gate', () => {
    const gate = readFileSync(path.join(root, 'public/js/site-gate.js'), 'utf8');
    expect(gate).toContain('x-csrf-token');
    expect(gate).toContain('postWithCsrf');
    // 不許再有裸 fetch 直接打需要 CSRF 的端點
    expect(gate).not.toMatch(/fetch\(\s*'\/api\/portal\/auth\/(login|logout)'/);

    const help = readFileSync(path.join(root, 'public/help.html'), 'utf8');
    const logoutAt = help.indexOf("fetch('/api/portal/auth/logout'");
    expect(logoutAt).toBeGreaterThan(-1);
    expect(help.slice(logoutAt, logoutAt + 400)).toContain('x-csrf-token');
  });

  it('keeps all declaration services paused and consolidated under 暫停服務', () => {
    const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
    const returnPage = read('public/return.html');
    const storePage = read('public/portal/store.html');
    const lookupPage = read('public/lookup.html');
    const indexPage = read('public/index.html');
    const publicRoutes = read('src/routes/public.ts');
    const configSource = read('src/config.ts');

    // 所有申報服務均由暫停腳本接管，首頁卡片均顯示暫停收單
    expect(returnPage).toContain('/js/service-suspension.js');
    expect(returnPage).toContain(
      '<a href="/return.html" class="active nav-paused" aria-current="page" title="暫停收單，仍可進入查看">行貨退貨 · 暫停</a>',
    );
    expect(indexPage).toContain('一般NDRF申報<span class="badge-paused">暫停收單</span>');
    expect(indexPage).toContain('Urgent Order<span class="badge-paused">暫停收單</span>');
    expect(indexPage).toContain('突發性銷售<span class="badge-paused">暫停收單</span>');
    expect(indexPage).toContain('行貨退貨報數<span class="badge-paused">暫停收單</span>');

    // 一般 NDRF 頁面隱藏表單與分頁，保留暫停提示與暫停腳本
    expect(storePage).toContain('一般 NDRF 申報（暫停）');
    expect(storePage).toContain('/js/service-suspension.js');

    // 後端：獨立重開開關預設關閉（false），需要時可透過環境變數重開
    expect(configSource).toContain("bool('PUBLIC_URGENT_WRITES_REOPENED', false)");
    expect(configSource).toContain("bool('PUBLIC_SALES_WRITES_REOPENED', false)");
    const between = (from: string, to: string) => publicRoutes.slice(
      publicRoutes.indexOf(from),
      publicRoutes.indexOf(to),
    );
    expect(between("'/urgent/submit'", "'/urgent/template'")).toContain('requireUrgentWritesOpen');
    expect(between("'/sales/submit'", "'/sales/template'")).toContain('requireSalesWritesOpen');
    expect(between("'/return/submit'", "'/return/template'")).toContain('requirePublicWritesOpen');

    // 查詢／修改頁由暫停腳本接管，同時保留 lookup.js 逐單判斷邏輯供重開時使用
    expect(lookupPage).toContain('/js/service-suspension.js');
    expect(read('public/js/lookup.js')).toContain('suspendedFor');

    // 教學頁要跟得上：第 9 節標明暫停
    expect(read('public/help.html')).toContain('9. 行貨退貨報數（暫停收單，仍可進入查看）');
  });

  it('tells stores to use the company Portal from every paused page', () => {
    const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
    const suspension = read('public/js/service-suspension.js');

    // 平台暫停時，共用橫幅要同時顯示公司 Portal 的申報入口。
    expect(suspension).toContain('店舖申報的項目，需要使用公司 Portal 提交');
    expect(suspension).toContain('http://portal.sasa.com/PIS/app?page=Calendar&service=page');

    // 已暫停的頁面全部載入同一個暫停腳本，橫幅才會出現。
    for (const page of [
      'public/portal/store.html',
      'public/urgent.html',
      'public/sales.html',
      'public/return.html',
      'public/lookup.html',
    ]) {
      expect(read(page), page).toContain('/js/service-suspension.js');
    }

    // 首頁的暫停服務卡片上方亦要有同一個入口。
    const home = read('public/index.html');
    expect(home).toContain('店舖申報的項目');
    expect(home).toContain('portal.sasa.com/PIS/app?page=Calendar');
  });

  it('shows the RP Team review policy on the Urgent Order page', () => {
    // 服務暫停期間仍可進入 Urgent 頁；重開前先講清楚 RP Team 會按合理落貨數量
    // 及 D001 庫存量調整或取消，避免店舖以為申報數量一定全數落貨。
    const page = readFileSync(path.join(root, 'public/urgent.html'), 'utf8');
    expect(page).toContain('RP Team 審核安排');
    expect(page).toContain('RP Team 將會評估');
    expect(page).toContain('合理落貨數量');
    expect(page).toContain('D001 庫存量');
    expect(page).toContain('調整或取消');
    expect(page).toContain('class="urgent-review-table urgent-review-table--limit"');
    // 實際對照表：D001 庫存量 → Limit Qty，五個級別缺一不可
    expect(page).toContain('Limit Qty');
    expect(page).toContain('&gt; 10,000');
    expect(page).toContain('≤ 492');
    expect(page).toContain('&gt; 5,000');
    expect(page).toContain('≤ 192');
    expect(page).toContain('&gt; 1,000');
    expect(page).toContain('≤ 96');
    expect(page).toContain('&gt; 500');
    expect(page).toContain('≤ 24');
    expect(page).toContain('≤ 500');
    expect(page).toContain('≤ 12');

    // 公開頁只載入 style.css，表格樣式必須放在那裡
    const style = readFileSync(path.join(root, 'public/css/style.css'), 'utf8');
    expect(style).toContain('.urgent-review {');
    expect(style).toContain('.urgent-review-table {');
    expect(style).toContain('.urgent-review-table--limit {');
  });

  it('wires the admin peak limit settings and the public limits refresh', () => {
    const adminHtml = readFileSync(path.join(root, 'public/admin/index.html'), 'utf8');
    expect(adminHtml).toContain('id="urgent_limits_card"');
    expect(adminHtml).toContain('data-lazy-section="urgent-limits"');
    expect(adminHtml).toContain('/js/admin-urgent-limits.js');
    expect(adminHtml).toContain('id="ul_preview_body"');

    const adminScript = readFileSync(path.join(root, 'public/js/admin-urgent-limits.js'), 'utf8');
    expect(adminScript).toContain('/api/admin/urgent-limits');
    expect(adminScript).toContain('__urgentLimitsRefresh');
    expect(readFileSync(path.join(root, 'public/js/admin.js'), 'utf8')).toContain("'urgent-limits'");

    // 店舖頁保留基本表作 fallback，載入後才由 API 換成旺季限額
    const urgentPage = readFileSync(path.join(root, 'public/urgent.html'), 'utf8');
    expect(urgentPage).toContain('id="urgent_limit_body"');
    expect(urgentPage).toContain('id="urgent_limit_peak"');
    expect(urgentPage).toContain('id="urgent_qty_max_text"');
    const urgentScript = readFileSync(path.join(root, 'public/js/urgent.js'), 'utf8');
    expect(urgentScript).toContain('/api/public/urgent/limits');
    expect(urgentScript).toContain('qtyMax');
    expect(urgentScript).toContain('syncQtyMax');

    // 查詢／修改及後台編輯亦要跟隨旺季每筆上限
    expect(readFileSync(path.join(root, 'public/lookup.html'), 'utf8')).toContain('id="f_u_qty_max"');
    expect(readFileSync(path.join(root, 'public/js/lookup.js'), 'utf8')).toContain('/api/public/urgent/limits');
    expect(adminHtml).toContain('id="a_qty_max"');
    expect(readFileSync(path.join(root, 'public/js/admin.js'), 'utf8')).toContain('refreshUrgentQtyMax');
  });

  it('shop-facing password boxes do not invite browser autofill, and trim before sending', () => {
    const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
    // 一台電腦會輪流登入多間店（RP Team）或多個 OM。Chrome 會把上一個帳戶的
    // 密碼自動填進同一個框，畫面上同樣是一排圓點，看起來像已打對，實際送出
    // 舊密碼換來「密碼不正確」。所以店舖／OM 的密碼框一律關閉自動填入。
    for (const file of ['public/js/site-gate.js', 'public/portal/js/portal.js', 'public/portal/om.html']) {
      expect(read(file), file).not.toContain('autocomplete="current-password"');
      expect(read(file), file).toContain('autocomplete="off"');
    }
    // 由 WhatsApp／電郵複製密碼常夾帶尾隨空白或換行，送出前必須 trim。
    expect(read('public/js/site-gate.js')).toContain("const pass = (passInput.value || '').trim();");
    expect(read('public/portal/js/portal.js')).toContain("const pass = (passInput.value || '').trim();");
    expect(read('public/portal/js/om.js')).toContain("const pass = ($('om_login_pass')?.value || '').trim();");
  });
});

describe('門店主檔同步入口', () => {
  const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

  it('keeps the bundled-template sync button wired to its endpoint', () => {
    // 主檔改動只 commit 到 repo、唔上載 CSV 時，DB 會停留在舊版（HBB2 就係咁
    // 消失了 34 日）。除了啟動同步，後台亦要有手動入口；HTML 與 JS 要同步。
    // id 必須同「按門店主檔同步 Store 帳戶」(btn_store_sync) 分開：
    // $() 只會取第一個同名元素，重複 id 會令其中一粒按鈕永遠無反應。
    const html = read('public/admin/index.html');
    expect(html.match(/id="btn_store_master_sync"/g) ?? []).toHaveLength(1);
    expect(read('public/js/admin.js')).toContain("$('btn_store_master_sync').addEventListener");
    expect(read('public/js/admin.js')).toContain("'/api/admin/stores/sync-master'");
  });

  it('syncs the bundled store master on boot instead of only seeding an empty table', () => {
    const entry = read('src/index.ts');
    expect(entry).toContain('syncStoreMasterOnBoot');
    expect(entry).toContain('storesMasterSyncOnBoot');
    expect(entry).not.toContain('stores master empty');
    expect(read('src/config.ts')).toContain("bool('STORES_MASTER_SYNC_ON_BOOT', true)");
  });
});

describe('RP Connect 品牌鎖定', () => {
  const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

  it('uses the full brand name in the password notification copy (WhatsApp / email)', () => {
    // 派密碼係店舖第一次、亦係最多次接觸平台名稱的地方。公司另有系統叫「Portal」，
    // 只寫「RP 連繫網」或舊寫法「RP 連繫網（RP Connect）」都容易被混淆，所以
    // WhatsApp 內文、郵件內文、郵件主旨一律用全名。
    const script = read('public/js/admin.js');
    expect(script).toContain('RP Connect — RP 連繫網申報平台已為貴店設定專屬登入密碼');
    expect(script).toContain('RP Connect — RP 連繫網申報平台已為您設定專屬登入帳號');
    expect(script).toContain("encodeURIComponent('RP Connect — RP 連繫網申報平台 專屬登入密碼')");
    // 舊寫法不可回頭
    expect(script).not.toContain('RP 連繫網（RP Connect）');
  });

  it('shows database-driven notices once on every shop and OM page', () => {
    // 公司另有系統叫 Portal，改名通告要顯示一次；但通告內容改由後台維護，
    // 前端不可再寫死任何文案，否則下次改字又要改程式碼。
    const pages = [
      'public/portal/zero-sales.html',
      'public/portal/store.html',
      'public/portal/designated-sku.html',
      'public/portal/om.html',
      'public/urgent.html',
      'public/sales.html',
      'public/return.html',
      'public/lookup.html',
      'public/help.html',
    ];
    for (const page of pages) {
      expect(read(page), page).toContain('/js/portal-notice.js');
    }

    const script = read('public/js/portal-notice.js');
    expect(script).toContain("fetch('/api/public/notice'");
    // 記號要帶版本，否則「重新推送」會被舊記號擋住
    expect(script).toContain('rp_notice_');
    expect(script).toContain('_r${notice.revision}');
    // 關閉記號存 localStorage（不是 sessionStorage：關掉瀏覽器再開不應重提）
    expect(script).not.toContain('sessionStorage.setItem');
    // 樣式放在 style.css，公開頁（無載入 portal.css）才吃得到
    expect(read('public/css/style.css')).toContain('.portal-notice {');

    // 改名通告本身由 migration 寫入，之後可以在後台改字／停用
    const migration = read('src/db/migrations/037_portal_notices.sql');
    expect(migration).toContain('RP Portal 已改名為');
    expect(migration).toContain('SASA Portal');

    // 後台入口
    const adminHtml = read('public/admin/index.html');
    expect(adminHtml).toContain('id="sec-notice"');
    expect(adminHtml).toContain('data-subnav-target="sec-notice"');
    expect(adminHtml).toContain('/js/admin-notices.js');
  });

  it('零銷售店舖清單顯示貨源與 RP Type（原表值，不做推斷）', () => {
    const script = read('public/portal/js/zero-sales.js');
    // 資料來源就是上載原表的欄名，改名會令 payload 取不到值 → 靜靜變空
    expect(script).toContain("payloadVal(it, 'Supply Source')");
    expect(script).toContain("payloadVal(it, 'RP Type')");
    expect(script).toContain("payloadVal(it, 'Safety Stock (現時)')");
    expect(script).toContain("payloadVal(it, 'Shop Stock Qty (CM)')");
    // 掛在「描述」下方而不是另開欄：多開欄會超出 1200px 卡片，回覆按鈕要橫向捲
    expect(script).toContain('propsLine(it)');
    expect(script).toContain('zs-props-stock');
    // 供應來源分色（Warehouse / Vendor），其他值用中性色
    expect(script).toContain("v.includes('warehouse')");
    expect(script).toContain("v.includes('vendor')");
    // 搜尋也要找到貨源與 RP Type
    expect(script).toContain("it.payload && it.payload['Supply Source']");

    const css = read('public/css/style.css');
    expect(css).toContain('.zs-props');
    expect(css).toContain('.zs-prop-wh');
    expect(css).toContain('.zs-prop-vd');
    // 店舖回覆 / 重複提示改用 class 定位，不可回頭靠 nth-child
    expect(css).toContain('table.zs-table td.zs-c-reply');
    expect(css).not.toContain('table.zs-table td:nth-child(7)');

    // 匯出檔同步加一欄，畫面有看到的資料 Excel 亦要有
    const lib = read('src/lib/zeroSales.ts');
    expect(lib).toContain("'Warehouse/Vendor',");
    expect(lib.indexOf("'Warehouse/Vendor'")).toBeLessThan(lib.indexOf("'SKU上載日期'"));
  });
});

describe('DOM id 唯一性', () => {
  it('每個 id 在頁面內只出現一次（getElementById 只命中首個，重複會令錯誤訊息顯示錯位置）', () => {
    const pages = [
      'admin/index.html', 'admin/login.html', 'index.html', 'help.html', 'sales.html', 'urgent.html', 'return.html', 'lookup.html',
      'portal/index.html', 'portal/om.html', 'portal/zero-sales.html', 'portal/store.html', 'portal/designated-sku.html', 'portal/reviewer.html',
    ];
    for (const page of pages) {
      const html = readFileSync(path.join(root, 'public', page), 'utf8');
      const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
      const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
      expect(dup, `${page} 有重複 id`).toEqual([]);
    }
  });
});

function collectCopyFiles(dir: string, exts: string[], out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectCopyFiles(full, exts, out);
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

describe('文案錯別字', () => {
  it('回覆一律寫「回覆」，不混入「回復」', () => {
    const files = [
      ...collectCopyFiles(path.join(root, 'public'), ['.html', '.js', '.css']),
      ...collectCopyFiles(path.join(root, 'src'), ['.ts']),
    ];
    const offenders = files
      .filter((file) => readFileSync(file, 'utf8').includes('回復'))
      .map((file) => path.relative(root, file).replace(/\\/g, '/'));
    expect(offenders).toEqual([]);
  });
});

describe('動態 SVG 圖表與匯出保護', () => {
  const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

  it('ChartLite 支援 SVG 動態展開、聚焦及無障礙減動，並於 ChartExport 清除動畫狀態', () => {
    const chartLite = read('public/js/chart-lite.js');
    expect(chartLite).toContain('ctClipReveal');
    expect(chartLite).toContain('prefers-reduced-motion');
    expect(chartLite).toContain('shouldAnimate');
    expect(chartLite).toContain('toggleSeries');

    const chartExport = read('public/js/chart-export.js');
    expect(chartExport).toContain("clone.classList.remove('ct-anim', 'has-focus')");
    expect(chartExport).toContain('.ct-last-halo');
  });

  it('Exec 專頁圖表具備動態 SVG 展開、聚焦降噪、十字準線與互動圖例，且 .stk-share / .om-share 維持 HTML 結構', () => {
    const execJs = read('public/portal/js/exec.js');
    const execCss = read('public/portal/css/exec.css');
    expect(execJs).toContain('exec-anim');
    expect(execJs).toContain('legend-btn');
    expect(execJs).toContain('exec-guide');
    expect(execCss).toContain('execClipReveal');
    expect(execCss).toContain('has-focus');
    expect(execCss).toContain('prefers-reduced-motion');

    // .stk-share / .om-share 保留原本 HTML 按鈕結構
    expect(read('public/js/admin-stock.js')).toContain('stk-share-col');
    expect(read('public/portal/js/om.js')).toContain('om-share-col');
  });

  it('Exec 頁首副標兩個角色分支都保留 meta_period_text（否則 loadOverview 會中斷，總覽全空白）', () => {
    const execJs = read('public/portal/js/exec.js');
    const branches = [...execJs.matchAll(/'(<span>RP Connect · (?:Buyer|Executive) Portal[\s\S]*?)'/g)].map((m) => m[1]);
    expect(branches).toHaveLength(2);
    for (const branch of branches) {
      expect(branch).toContain('id="meta_period_text"');
    }
  });
});

describe('店舖版面優化與零死鏈／死圖保護', () => {
  const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

  it('店舖 90日零銷售具備可折疊規則、4 狀態摘要篩選卡、可回倉篩選、手機卡片與結構化回覆視窗', () => {
    const html = read('public/portal/zero-sales.html');
    const js = read('public/portal/js/zero-sales.js');
    const css = read('public/css/style.css');
    const portalCss = read('public/portal/css/portal.css');

    expect(html).toContain('portal-tabs portal-tabs--store');
    expect(html).toContain('id="store_chip"');
    expect(html).toContain('class="nav-more"');
    expect(html).toContain('id="btn_zs_guide"');
    expect(html).toContain('id="zs_guide_drawer"');
    expect(html).toContain('id="zs_stat_cards"');
    expect(html).toContain('id="f_only_wh"');
    expect(html).toContain('只看倉貨（可回倉）');
    expect(html).toContain('id="zs_cards"');
    expect(html).toContain('id="reply_sku_card"');
    expect(html).toContain('id="dash_verdict"');
    expect(html).toContain('id="miss_verdict"');

    expect(js).toContain('倉貨（可回倉）');
    expect(js).toContain('renderStatCards');
    expect(js).toContain('renderReplySkuCard');
    expect(js).toContain('zs-table--store');
    expect(js).toContain('badge-auto-confirm');

    expect(css).toContain('.topbar-store-chip');
    expect(css).toContain('.nav-more-menu');
    expect(css).toContain('#panel_zs .zs-table-wrap');
    expect(portalCss).toContain('.portal-tabs.portal-tabs--store');
    expect(portalCss).toContain('.dash-verdict');
  });

  it('所有店舖頁面的本地連結、樣式、腳本與圖片均可正常載入（無死 link、無死圖）', async () => {
    const storePages = [
      'index.html',
      'portal/zero-sales.html',
      'portal/designated-sku.html',
      'portal/store.html',
      'urgent.html',
      'sales.html',
      'return.html',
      'lookup.html',
      'help.html',
    ];
    const refs = new Set<string>();
    const idsByPage = new Map<string, Set<string>>();

    for (const page of storePages) {
      const html = read(`public/${page}`);
      idsByPage.set(`/${page}`, new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])));
      for (const m of html.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
        const raw = m[1];
        if (!raw || raw === '#' || /^(?:https?:|mailto:|data:|javascript:)/i.test(raw)) continue;
        if (raw.startsWith('#')) {
          expect(idsByPage.get(`/${page}`)!.has(raw.slice(1)), `${page} 缺少錨點 ${raw}`).toBe(true);
          continue;
        }
        const [urlPart] = raw.split('#');
        const clean = urlPart.split('?')[0];
        if (clean.startsWith('/api/')) continue;
        refs.add(clean);
      }
    }

    for (const url of refs) {
      const res = await request(app).get(url);
      expect(res.status, `資源無法載入: ${url}`).toBe(200);
      expect(res.headers['content-length'] === '0', `空檔案: ${url}`).toBe(false);
    }
  });
});
