// @ts-check
/**
 * 调色板匹配（纯函数）：软直方图 + 覆盖度的近似 EMD 打分。
 *
 * 为什么不用「最近色距离」：单色最近距离只要画面里有一个像素近似就算命中，
 * 于是「白底上一点红」能排到「整片红墙」前面。地球搬运距离（EMD）的思想是
 * 「把查询色搬到画面色的总代价」，既看颜色距离、也看这块颜色占多大面积。
 * 完整 EMD 需要解运输问题（每张图都解一次不现实），这里用双向软匹配近似：
 *   A→B：查询里的每个颜色，在画面里找「占比大且颜色近」的落点；
 *   B→A：画面里的每块颜色，能否被查询色解释（防止整片杂色图靠一块小同色蒙混）。
 * 两个方向平均，得到 0~1 的覆盖度分，兼顾精度与召回。
 */
import { rgbToOklab, oklabDist, oklabChroma } from './oklab.js';

/** 中性色（黑白灰）的彩度门槛，与 search.js 保持一致 */
export const NEUTRAL_CHROMA = 0.022;

/**
 * 把各种历史格式的调色板统一成 [{ hex, pop, lab, chroma }]。
 * 支持：字符串 JSON、[{h,p}]、[{hex,pop}]、['#rrggbb']、单个 hex。
 * @param {unknown} palette
 * @param {string} [dominant] 调色板为空时的兜底主色
 */
export function toLabPalette(palette, dominant = '') {
  const out = [];
  let arr = null;
  if (Array.isArray(palette)) arr = palette;
  else if (typeof palette === 'string' && palette.trim()) {
    try {
      const v = JSON.parse(palette);
      if (Array.isArray(v)) arr = v;
    } catch {
      arr = null;
    }
    if (!arr) arr = [{ hex: palette.trim(), pop: 1 }];
  }
  for (const c of arr || []) {
    let hex = '';
    let pop = 0;
    if (typeof c === 'string') {
      hex = c;
      pop = 0;
    } else if (c && typeof c === 'object') {
      const obj = /** @type {any} */ (c);
      hex = String(obj.h || obj.hex || '');
      pop = Number(obj.p ?? obj.pop) || 0;
    }
    const lab = hex ? rgbToOklab(hex) : null;
    if (!lab) continue;
    out.push({ hex, pop, lab, chroma: oklabChroma(lab) });
  }
  if (!out.length && dominant) {
    const lab = rgbToOklab(dominant);
    if (lab) out.push({ hex: dominant, pop: 1, lab, chroma: oklabChroma(lab) });
  }
  // 占比全为 0（老数据只存了 hex 列表）时按均分处理，否则权重和会是 0
  const sum = out.reduce((n, c) => n + Math.max(0, c.pop), 0);
  if (sum <= 0) for (const c of out) c.pop = 1 / Math.max(1, out.length);
  else for (const c of out) c.pop = Math.max(0, c.pop) / sum;
  return out;
}

/**
 * 双向软匹配的覆盖度分。
 * @param {{lab:{L:number,a:number,b:number}, pop:number}[]} a 查询调色板（权重已归一）
 * @param {{lab:{L:number,a:number,b:number}, pop:number}[]} b 画面调色板
 * @param {number} tol 颜色距离衰减尺度（OKLab 单位，0.02 很严、0.25 很松）
 * @returns {{score:number, forward:number, backward:number}}
 */
export function softCoverage(a, b, tol = 0.12) {
  if (!a?.length || !b?.length) return { score: 0, forward: 0, backward: 0 };
  const t = Math.max(0.005, Number(tol) || 0.12);
  // 预测衰减用指数而不是线性截断：颜色差一点不该直接判 0，差很多才会迅速趋 0
  const decay = (d) => Math.exp(-d / t);

  let forward = 0;
  let wa = 0;
  for (const q of a) {
    let best = 0;
    for (const c of b) {
      const v = c.pop * decay(oklabDist(q.lab, c.lab));
      if (v > best) best = v;
    }
    forward += q.pop * best;
    wa += q.pop;
  }
  forward = wa ? forward / wa : 0;

  let backward = 0;
  let wb = 0;
  for (const c of b) {
    let best = 0;
    for (const q of a) {
      const v = q.pop * decay(oklabDist(c.lab, q.lab));
      if (v > best) best = v;
    }
    backward += c.pop * best;
    wb += c.pop;
  }
  backward = wb ? backward / wb : 0;

  return { score: 0.55 * forward + 0.45 * backward, forward, backward };
}

/**
 * 按查询色的中性/彩色性质过滤画面调色板。
 * 灰图不该命中红色查询，红色图也不该命中黑色查询。
 * @param {ReturnType<typeof toLabPalette>} list
 * @param {boolean} queryNeutral
 */
export function filterByNeutrality(list, queryNeutral) {
  const keep = list.filter((c) => {
    const neutral = c.chroma < NEUTRAL_CHROMA || c.lab.L < 0.02 || c.lab.L > 0.98;
    return queryNeutral ? neutral : !neutral;
  });
  return keep;
}

/** 单个颜色的中性判断（与 filterByNeutrality 同一口径） */
export function isNeutralLab(lab, chroma = oklabChroma(lab)) {
  return chroma < NEUTRAL_CHROMA || lab.L < 0.02 || lab.L > 0.98;
}
