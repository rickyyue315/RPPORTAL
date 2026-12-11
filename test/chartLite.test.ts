import { describe, expect, it } from 'vitest';
// chart-lite.js 是瀏覽器用的 classic script（無 export），import 時只會掛上 globalThis.ChartLite，
// 不會碰 DOM，所以可以在 node 環境直接測試入面的純函數。
import '../public/js/chart-lite.js';

interface ChartTick { t: number; label: string }
interface ChartPoint { x: number; y: number }
interface ChartLiteApi {
  toTime: (value: unknown) => number;
  fmtDay: (t: number, withYear?: boolean) => string;
  scaleX: (t: number, minT: number, maxT: number, x0: number, x1: number) => number;
  niceMax: (value: number, tickCount?: number) => number;
  niceRange: (minV: number, maxV: number, tickCount?: number) => { min: number; max: number };
  dateTicks: (minT: number, maxT: number, count?: number) => ChartTick[];
  buildPath: (points: ChartPoint[]) => string;
  splitIndex: (points: { t: number }[], splitT: number) => number;
  barLabelIndices: (count: number, maxLabels?: number) => number[];
  weeklyLabelVisibility: (
    rows: { report_date: string; report_kind: string }[]
  ) => (row: { report_date: string; report_kind: string }) => boolean;
  placeValueLabels: (
    items: { idx: number; x: number; y: number; text: string; subLabel?: string; preferBelow?: boolean }[],
    bounds?: { minX?: number; maxX?: number; minY?: number; maxY?: number; dots?: { x: number; y: number }[] }
  ) => { idx: number; x0: number; x1: number; y0: number; y1: number; dir: string; tier: number; text: string; subLabel: string }[];
  shouldAnimate: (opts?: { animate?: boolean }, isRedraw?: boolean) => boolean;
  focusSeries: (el: unknown, keyOrIndex?: unknown) => void;
  toggleSeries: (el: unknown, key?: unknown) => boolean;
  bindLegend: (chartEl: unknown, legendEl: unknown) => void;
}

const ChartLite = (globalThis as unknown as { ChartLite: ChartLiteApi }).ChartLite;
const DAY = 86400000;
const d = (iso: string) => Date.parse(`${iso}T00:00:00Z`);

describe('chart-lite 純函數', () => {
  it('掛上 globalThis.ChartLite 並提供 renderLine / renderBarGrid', () => {
    expect(ChartLite).toBeTruthy();
    expect(typeof (ChartLite as unknown as { renderLine: unknown }).renderLine).toBe('function');
    expect(typeof (ChartLite as unknown as { renderBarGrid: unknown }).renderBarGrid).toBe('function');
    expect(typeof ChartLite.shouldAnimate).toBe('function');
    expect(typeof ChartLite.focusSeries).toBe('function');
    expect(typeof ChartLite.toggleSeries).toBe('function');
    expect(typeof ChartLite.bindLegend).toBe('function');
  });

  describe('shouldAnimate（首次動畫 vs 重繪跳過）', () => {
    it('預設首次繪製播放動畫，重繪或 animate: false 跳過', () => {
      expect(ChartLite.shouldAnimate({}, false)).toBe(true);
      expect(ChartLite.shouldAnimate(undefined, undefined)).toBe(true);
      expect(ChartLite.shouldAnimate({}, true)).toBe(false);
      expect(ChartLite.shouldAnimate({ animate: false }, false)).toBe(false);
      expect(ChartLite.shouldAnimate({ animate: true }, true)).toBe(false);
    });
  });

  describe('barLabelIndices（柱上標籤抽樣）', () => {
    it('點數少於上限時全部標示', () => {
      expect(ChartLite.barLabelIndices(0, 6)).toEqual([]);
      expect(ChartLite.barLabelIndices(1, 6)).toEqual([0]);
      expect(ChartLite.barLabelIndices(5, 6)).toEqual([0, 1, 2, 3, 4]);
    });

    it('點數多時隔開標示，但永遠包含第一根與最新一根', () => {
      const labels = ChartLite.barLabelIndices(52, 6);
      expect(labels[0]).toBe(0);
      expect(labels[labels.length - 1]).toBe(51);
      expect(labels.length).toBeLessThanOrEqual(6);
      for (let i = 1; i < labels.length; i += 1) expect(labels[i]).toBeGreaterThan(labels[i - 1]!);
    });

    it('標籤之間至少隔一個資料點，避免尾二與最新一點疊字', () => {
      const labels = ChartLite.barLabelIndices(14, 8);
      expect(labels[0]).toBe(0);
      expect(labels[labels.length - 1]).toBe(13);
      for (let i = 1; i < labels.length; i += 1) {
        expect(labels[i]! - labels[i - 1]!).toBeGreaterThanOrEqual(2);
      }
    });

    it('上限至少為 2，非法輸入不會爆', () => {
      expect(ChartLite.barLabelIndices(10, 1).length).toBeLessThanOrEqual(2);
      expect(ChartLite.barLabelIndices(Number.NaN, 6)).toEqual([]);
    });
  });

  describe('weeklyLabelVisibility（月結／週更數值標籤）', () => {
    it('同一月份有月結時，之前的週更不標；月結及之後未有新月結的週更照標', () => {
      const rows = [
        { report_date: '2026-09-30', report_kind: 'month_end' },
        { report_date: '2026-10-10', report_kind: 'weekly' },
        { report_date: '2026-10-24', report_kind: 'weekly' },
        { report_date: '2026-10-31', report_kind: 'month_end' },
        { report_date: '2026-11-07', report_kind: 'weekly' },
        { report_date: '2026-11-14', report_kind: 'weekly' },
      ];
      const show = ChartLite.weeklyLabelVisibility(rows);
      expect(show(rows[0]!)).toBe(true); // 月結永遠標
      expect(show(rows[1]!)).toBe(false); // 月結前的週更
      expect(show(rows[2]!)).toBe(false);
      expect(show(rows[3]!)).toBe(true); // 月結本身
      expect(show(rows[4]!)).toBe(true); // 11 月未有月結
      expect(show(rows[5]!)).toBe(true);
    });

    it('該月份沒有月結時，週更照標', () => {
      const rows = [
        { report_date: '2026-10-10', report_kind: 'weekly' },
        { report_date: '2026-10-17', report_kind: 'weekly' },
      ];
      const show = ChartLite.weeklyLabelVisibility(rows);
      expect(show(rows[0]!)).toBe(true);
      expect(show(rows[1]!)).toBe(true);
    });

    it('月結之後同月出現的週更照標；ad_hoc 不受影響', () => {
      const rows = [
        { report_date: '2026-10-15', report_kind: 'month_end' },
        { report_date: '2026-10-22', report_kind: 'weekly' },
        { report_date: '2026-10-29', report_kind: 'ad_hoc' },
      ];
      const show = ChartLite.weeklyLabelVisibility(rows);
      expect(show(rows[1]!)).toBe(true); // 10-15 月結之後，未有更後月結
      expect(show(rows[2]!)).toBe(true); // 非週更
    });

    it('同月有更後月結時，之前週更由新一個月結代表', () => {
      const rows = [
        { report_date: '2026-10-15', report_kind: 'month_end' },
        { report_date: '2026-10-22', report_kind: 'weekly' },
        { report_date: '2026-10-30', report_kind: 'month_end' },
        { report_date: '2026-10-31', report_kind: 'weekly' },
      ];
      const show = ChartLite.weeklyLabelVisibility(rows);
      expect(show(rows[1]!)).toBe(false); // 10-30 月結之前的週更
      expect(show(rows[3]!)).toBe(true); // 10-30 月結之後的週更
    });

    it('空資料時全部照標，不會爆', () => {
      const show = ChartLite.weeklyLabelVisibility([]);
      expect(show({ report_date: '2026-10-10', report_kind: 'weekly' })).toBe(true);
    });
  });

  describe('toTime / fmtDay', () => {
    it('把 YYYY-MM-DD 解成 UTC 日期（不受時區影響）', () => {
      expect(ChartLite.toTime('2026-10-23')).toBe(d('2026-10-23'));
      expect(ChartLite.toTime('2026-10-23T15:30:00')).toBe(d('2026-10-23'));
    });

    it('無法解析時回 NaN，不會拋錯', () => {
      expect(Number.isNaN(ChartLite.toTime(''))).toBe(true);
      expect(Number.isNaN(ChartLite.toTime(null))).toBe(true);
      expect(Number.isNaN(ChartLite.toTime('23/10/2026'))).toBe(true);
    });

    it('fmtDay 支援有／無年份', () => {
      expect(ChartLite.fmtDay(d('2026-01-05'))).toBe('01-05');
      expect(ChartLite.fmtDay(d('2026-01-05'), true)).toBe('2026-01-05');
    });
  });

  describe('niceMax', () => {
    it('向上取到好睇的刻度上限（永遠 >= 輸入值）', () => {
      expect(ChartLite.niceMax(8.81, 4)).toBe(10);
      expect(ChartLite.niceMax(100, 4)).toBe(100);
      expect(ChartLite.niceMax(1, 4)).toBe(1); // 0 / 0.25 / 0.5 / 0.75 / 1
      // 候選步距要夠密：10.71 若取到 20，線會壓在圖表底部一半
      expect(ChartLite.niceMax(10.71, 4)).toBe(12);
      expect(ChartLite.niceMax(30.3, 4)).toBe(32);
      expect(ChartLite.niceMax(1234, 4)).toBeGreaterThanOrEqual(1234);
    });

    it('0 / 負數 / 非數字都有安全下限，不會回 0 或 NaN', () => {
      expect(ChartLite.niceMax(0)).toBe(1);
      expect(ChartLite.niceMax(-5)).toBe(1);
      expect(ChartLite.niceMax(Number.NaN)).toBe(1);
    });

    it('結果可以被 ticks 整除（刻度間距一致）', () => {
      [3, 7.5, 8.3895, 61, 999].forEach((v) => {
        const top = ChartLite.niceMax(v, 4);
        expect(top / 4).toBeCloseTo(Math.round((top / 4) * 1e6) / 1e6, 6);
        expect(top).toBeGreaterThanOrEqual(v);
      });
    });
  });

  describe('niceRange（放大波動：容許非 0 起點）', () => {
    it('把窄幅比例擴成好睇的範圍（8.3%–11.9% → 8%–12%）', () => {
      expect(ChartLite.niceRange(8.3, 11.9, 4)).toEqual({ min: 8, max: 12 });
      expect(ChartLite.niceRange(0.083, 0.119, 4)).toEqual({ min: 0.08, max: 0.12 });
    });

    it('下限對齊後蓋不住上限時，自動換大一級步距（不出現怪刻度）', () => {
      // 舊寫法會回 7.8–10.2 蓋不住 10.4，或者出現 8.55 / 9.3 這種刻度
      const r = ChartLite.niceRange(8.3, 10.4, 4);
      expect(r.min).toBeLessThanOrEqual(8.3);
      expect(r.max).toBeGreaterThanOrEqual(10.4);
      const step = (r.max - r.min) / 4;
      expect(step).toBeCloseTo(0.8, 6); // 8.0 / 8.8 / 9.6 / 10.4 / 11.2
    });

    it('永遠包住輸入範圍，且 four 段等距', () => {
      [[0, 12.075], [8.3, 11.9], [0.001, 0.0037], [99, 100.4], [-5, 5]].forEach(([lo, hi]) => {
        const r = ChartLite.niceRange(lo!, hi!, 4);
        expect(r.min).toBeLessThanOrEqual(lo!);
        expect(r.max).toBeGreaterThanOrEqual(hi!);
        const step = (r.max - r.min) / 4;
        expect(step).toBeGreaterThan(0);
        [0, 1, 2, 3, 4].forEach((i) => {
          expect(r.min + step * i).toBeCloseTo(Math.round((r.min + step * i) * 1e6) / 1e6, 6);
        });
      });
    });

    it('尊重 ticks 數；非法／退化輸入安全退化（不會 NaN）', () => {
      const r3 = ChartLite.niceRange(8.3, 11.9, 3);
      expect(r3.min).toBeLessThanOrEqual(8.3);
      expect(r3.max).toBeGreaterThanOrEqual(11.9);
      const eq = ChartLite.niceRange(5, 5, 4);
      expect(eq.max).toBeGreaterThan(eq.min);
      const bad = ChartLite.niceRange(Number.NaN, 1, 4);
      expect(Number.isFinite(bad.min) && Number.isFinite(bad.max)).toBe(true);
      expect(bad.max).toBeGreaterThan(bad.min);
    });
  });

  describe('scaleX', () => {
    it('線性映射到像素（真實日期距離）', () => {
      const min = d('2026-01-01');
      const max = d('2026-01-11'); // 10 日跨度
      expect(ChartLite.scaleX(min, min, max, 0, 100)).toBe(0);
      expect(ChartLite.scaleX(max, min, max, 0, 100)).toBe(100);
      // 一個月結點（5 日前）應在中間，而不是被平均分配到 4 等份
      expect(ChartLite.scaleX(d('2026-01-06'), min, max, 0, 100)).toBeCloseTo(50, 6);
      expect(ChartLite.scaleX(min + DAY, min, max, 0, 100)).toBeCloseTo(10, 6);
    });

    it('domain 退化或非法時回 x0，不產生 NaN', () => {
      const min = d('2026-01-01');
      expect(ChartLite.scaleX(min, min, min, 20, 200)).toBe(20);
      expect(ChartLite.scaleX(Number.NaN, min, min + DAY, 20, 200)).toBe(20);
      expect(ChartLite.scaleX(min, Number.NaN, Number.NaN, 20, 200)).toBe(20);
    });
  });

  describe('dateTicks', () => {
    it('在真實日期範圍內等距取樣，首尾貼住 domain', () => {
      const min = d('2026-10-01');
      const max = d('2026-11-01'); // 31 日
      const ticks = ChartLite.dateTicks(min, max, 4);
      expect(ticks).toHaveLength(4);
      expect(ticks[0].t).toBe(min);
      expect(ticks[3].t).toBe(max);
      // 中間兩個是真實日期，且距離相等（線性時間軸）
      expect(ticks[1].t - ticks[0].t).toBeCloseTo((max - min) / 3, -20);
      expect(ticks[2].t - ticks[1].t).toBeCloseTo((max - min) / 3, -20);
    });

    it('label 是 MM-DD，且嚴格遞增', () => {
      const ticks = ChartLite.dateTicks(d('2026-10-01'), d('2026-12-25'), 6);
      ticks.forEach((tick) => expect(tick.label).toMatch(/^\d{2}-\d{2}$/));
      for (let i = 1; i < ticks.length; i += 1) expect(ticks[i].t).toBeGreaterThan(ticks[i - 1].t);
    });

    it('只有一個日期時回單一 tick（呼叫端不應畫線，但也不會爆）', () => {
      const only = d('2026-10-25');
      expect(ChartLite.dateTicks(only, only, 4)).toEqual([{ t: only, label: '10-25' }]);
    });

    it('非法 domain 回空陣列', () => {
      expect(ChartLite.dateTicks(Number.NaN, Number.NaN, 4)).toEqual([]);
    });

    it('tick 數被夾在 2 至 8 之間', () => {
      const min = d('2026-01-01');
      const max = d('2026-02-01');
      expect(ChartLite.dateTicks(min, max, 1)).toHaveLength(2);
      expect(ChartLite.dateTicks(min, max, 99)).toHaveLength(8);
      expect(ChartLite.dateTicks(min, max, undefined)).toHaveLength(4);
    });
  });

  describe('buildPath（缺值必須斷線，不可畫 0）', () => {
    it('連續點用 M 起、L 連', () => {
      expect(ChartLite.buildPath([{ x: 0, y: 10 }, { x: 10, y: 20 }])).toBe('M0 10 L10 20');
    });

    it('缺值（NaN / null / undefined）後重新起筆', () => {
      const d1 = ChartLite.buildPath([
        { x: 0, y: 10 },
        { x: 10, y: 20 },
        { x: 20, y: Number.NaN },
        { x: 30, y: 40 },
      ]);
      expect(d1).toBe('M0 10 L10 20 M30 40');
      const d2 = ChartLite.buildPath([
        { x: 0, y: Number.NaN },
        { x: 10, y: 20 },
        { x: 20, y: null as unknown as number },
        { x: 30, y: 40 },
      ]);
      expect(d2).toBe('M10 20 M30 40');
    });

    it('全部缺值或空陣列時回空字串（呼叫端不會畫出假線）', () => {
      expect(ChartLite.buildPath([])).toBe('');
      expect(ChartLite.buildPath([{ x: 0, y: Number.NaN }])).toBe('');
      expect(ChartLite.buildPath(undefined as unknown as ChartPoint[])).toBe('');
    });

    it('像素值四捨五入到小數兩位，避免超長 d 字串', () => {
      expect(ChartLite.buildPath([{ x: 1.234567, y: 9.876543 }])).toBe('M1.23 9.88');
    });
  });
});

describe('ChartLite.splitIndex（把線分成「12 個月前」與「最近 12 個月」兩段）', () => {
  const pts = [d('2025-01-05'), d('2025-09-05'), d('2026-01-05'), d('2026-10-05')].map((t) => ({ t }));

  it('回傳第一個不早於分界日的索引', () => {
    expect(ChartLite.splitIndex(pts, d('2025-09-05'))).toBe(1);
    expect(ChartLite.splitIndex(pts, d('2025-12-01'))).toBe(2);
  });

  it('分界日早於全部點 → 0；晚於全部點 → -1', () => {
    expect(ChartLite.splitIndex(pts, d('2024-01-01'))).toBe(0);
    expect(ChartLite.splitIndex(pts, d('2027-01-01'))).toBe(-1);
  });

  it('無效輸入安全退化（不拋錯）', () => {
    expect(ChartLite.splitIndex(pts, Number.NaN)).toBe(-1);
    expect(ChartLite.splitIndex([], d('2026-01-01'))).toBe(-1);
    expect(ChartLite.splitIndex(undefined as unknown as { t: number }[], d('2026-01-01'))).toBe(-1);
  });
});

describe('ChartLite.placeValueLabels（雙行 % + 數值智慧無重疊排版）', () => {
  it('寬鬆月結點全部顯示，互不重疊且在邊界內', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({
      idx: i,
      x: 50 + i * 95,
      y: 130 + (i % 2 === 0 ? -10 : 10),
      text: `${(9.5 - i * 0.1).toFixed(2)}%`,
      subLabel: `$${(15.2 - i * 0.2).toFixed(1)}M`,
    }));
    const bounds = { minX: 44, maxX: 980, minY: 4, maxY: 260, dots: items };
    const placed = ChartLite.placeValueLabels(items, bounds);
    expect(placed).toHaveLength(10);
    for (let i = 0; i < placed.length; i += 1) {
      const a = placed[i]!;
      expect(a.y0).toBeGreaterThanOrEqual(bounds.minY);
      expect(a.y1).toBeLessThanOrEqual(bounds.maxY);
      expect(a.subLabel).toMatch(/^\$\d+\.\dM$/);
      for (let j = i + 1; j < placed.length; j += 1) {
        const b = placed[j]!;
        const overlap = a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
        expect(overlap).toBe(false);
      }
    }
  });

  it('密集週更點自動上下錯開多層顯示，互不重疊且永遠保留首尾點', () => {
    const items = [
      { idx: 0, x: 50, y: 120, text: '10.12%', subLabel: '$18.4M' },
      { idx: 1, x: 250, y: 125, text: '9.40%', subLabel: '$17.1M' },
      { idx: 2, x: 500, y: 130, text: '8.90%', subLabel: '$16.0M' },
      // 右端密集週更點（僅相隔 20px）
      { idx: 3, x: 820, y: 135, text: '8.75%', subLabel: '$15.8M' },
      { idx: 4, x: 840, y: 138, text: '8.50%', subLabel: '$15.3M' },
      { idx: 5, x: 860, y: 136, text: '8.62%', subLabel: '$15.5M' },
      { idx: 6, x: 880, y: 134, text: '8.57%', subLabel: '$15.2M' },
    ];
    const bounds = { minX: 44, maxX: 900, minY: 4, maxY: 265, dots: items };
    const placed = ChartLite.placeValueLabels(items, bounds);
    const idxs = placed.map((p) => p.idx);
    expect(idxs).toContain(0);
    expect(idxs).toContain(6);
    expect(placed.length).toBeGreaterThanOrEqual(6);
    // 密集點中至少有上、下兩邊錯開
    const denseDirs = new Set(placed.filter((p) => p.idx >= 3).map((p) => p.dir));
    expect(denseDirs.size).toBe(2);
    for (let i = 0; i < placed.length; i += 1) {
      for (let j = i + 1; j < placed.length; j += 1) {
        const a = placed[i]!;
        const b = placed[j]!;
        const overlap = a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
        expect(overlap).toBe(false);
      }
    }
  });
});
