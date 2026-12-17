// @ts-check
/**
 * 自适应画质增强参数（逐图决策）。
 *
 * 思路参考工业界/学术界主流的「退化估计 + 无参考质量引导参数搜索」：
 * 1. 先实测当前图片（或 AI 超分产物）的退化：拉普拉斯方差（模糊）、
 *    Immerkær 噪声估计、8×8 块效应、平坦区占比、亮度动态范围；
 * 2. 按内容类型 + 退化程度生成候选参数（锐化 / 去噪 / 局部对比）；
 * 3. 在 256px 灰度预览上真实执行每个候选，用综合无参考指标打分：
 *    清晰度增益（拉普拉斯方差）− 噪声放大 − 过冲/白边 − 高光阴影裁切 + 动态范围增益；
 * 4. 选得分最高的组合用于整图。
 *
 * 与 BRISQUE/NIQE 那类固定权重模型不同，这里不需要额外权重文件，
 * 而是直接对「这张图 + 这组参数」做分析合成（analysis-by-synthesis），
 * 等价于一个极轻量的逐图网格搜索 / 坐标搜索，几毫秒到几十毫秒即可完成。
 */
import sharp from 'sharp';
import {
  laplacianVariance,
  noiseSigma,
  flatRatio,
} from './degrade.js';
import { planFinish } from './enhance-plan.js';
import { sharpenPasses, claheParams, denoiseKernel } from './detail-finish.js';

const PROBE_SIZE = 224;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function round2(v) {
  return Number(Number(v).toFixed(2));
}

/** 灰度统计：均值、1%/99% 动态范围、暗部/亮部裁切比例 */
export function toneStats(gray, width, height) {
  const hist = new Uint32Array(256);
  const total = Math.max(1, width * height);
  let sum = 0;
  for (let i = 0; i < total; i++) {
    const v = gray[i];
    hist[v]++;
    sum += v;
  }
  let acc = 0;
  let p1 = 0;
  let p99 = 255;
  const lowNeed = total * 0.01;
  const highNeed = total * 0.99;
  let gotLow = false;
  let gotHigh = false;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (!gotLow && acc >= lowNeed) {
      p1 = v;
      gotLow = true;
    }
    if (!gotHigh && acc >= highNeed) {
      p99 = v;
      gotHigh = true;
    }
    if (gotLow && gotHigh) break;
  }
  let dark = 0;
  let bright = 0;
  for (let v = 0; v <= 2; v++) dark += hist[v];
  for (let v = 253; v <= 255; v++) bright += hist[v];
  return {
    mean: round2(sum / total),
    p1,
    p99,
    range: Math.max(0, p99 - p1),
    clippedDark: dark / total,
    clippedBright: bright / total,
  };
}

/** 从灰度图提取决策所需的全部指标（不落盘、纯计算） */
export function analyzeGray(gray, width, height) {
  const lap = laplacianVariance(gray, width, height);
  const noise = noiseSigma(gray, width, height);
  const flat = flatRatio(gray, width, height);
  const tone = toneStats(gray, width, height);
  // 强边缘平均强度（梯度幅值前 10% 的均值）：比拉普拉斯方差更抗噪，
  // 用来衡量「真实结构边缘」有多锐，而不是把噪点放大也算成变清晰。
  const gh = new Uint32Array(512);
  let gCount = 0;
  for (let y = 0; y < height - 1; y++) {
    for (let x = 0; x < width - 1; x++) {
      const i = y * width + x;
      const g = Math.min(511, Math.abs(gray[i + 1] - gray[i]) + Math.abs(gray[i + width] - gray[i]));
      gh[g]++;
      gCount++;
    }
  }
  let detail = 0;
  if (gCount) {
    const need = Math.ceil(gCount * 0.1);
    let acc = 0;
    let sum = 0;
    for (let g = 511; g >= 0; g--) {
      const take = Math.min(gh[g], Math.max(0, need - acc));
      if (take > 0) {
        sum += take * g;
        acc += take;
      }
      if (acc >= need) break;
    }
    detail = sum / Math.max(1, acc);
  }
  return {
    lapVar: Math.round(lap.variance),
    edgeRatio: Number(lap.edgeRatio.toFixed(3)),
    detail: Number(detail.toFixed(2)),
    noise: Number(noise.toFixed(2)),
    flat: Number(flat.toFixed(3)),
    contrast: tone.range,
    mean: tone.mean,
    clippedDark: Number(tone.clippedDark.toFixed(4)),
    clippedBright: Number(tone.clippedBright.toFixed(4)),
  };
}

/**
 * 生成候选参数。纯函数：给定内容类型、实测指标、模型风格基准，返回去重后的候选列表。
 * 候选空间刻意收窄：每张图最多 4×2×2=16 组，避免预览搜索拖慢批量增强。
 * @param {{kind?:string, metrics?:Record<string, any>, mode?:string, baseSharpen?:number}} [opts]
 */
export function buildCandidates({
  kind = 'other',
  metrics = {},
  mode = 'resample',
  baseSharpen = 0,
} = {}) {
  const fallbackBase = planFinish({ kind, metrics }).sharpen;
  // 显式模型风格只作为先验之一；同时混入这张图的实测退化（lapVar 越低越软）和产物类型，
  // 避免风格先验把候选区间锁死（例如选了柔和档就永远只给很弱的锐化，8K 成片发软也补不回来）。
  const stylePrior = Number(baseSharpen) > 0 ? Number(baseSharpen) : 0;
  const modeFactor = mode === 'ai' ? 1.18 : mode === 'transformer' ? 1.12 : mode === 'repair' ? 1.06 : 1;
  const lap = Number(metrics.lapVar);
  let sharpFactor = 1;
  if (Number.isFinite(lap)) {
    if (lap < 60) sharpFactor = 1.35;
    else if (lap < 120) sharpFactor = 1.2;
    else if (lap > 500) sharpFactor = 0.78;
    else if (lap > 300) sharpFactor = 0.88;
  }
  const measuredPrior = clamp(fallbackBase * sharpFactor * modeFactor, 0.12, 1.8);
  const maxByKind = {
    document: 0.55,
    anime: 1.25,
    person: 1.2,
    landscape: 1.6,
    product: 1.45,
    food: 1.35,
    animal: 1.4,
    architecture: 1.55,
    other: 1.55,
  }[kind] ?? 1.45;
  const flatFactor = Number(metrics.flat) > 0.7 ? 0.85 : 1;
  const hi = Math.min(1.75, maxByKind * flatFactor);
  const lo = kind === 'document' ? 0.12 : 0.15;
  // 风格先验与实测先验融合；文档类仍保持硬上限（避免文字白边）
  const prior = clamp(
    stylePrior > 0 ? stylePrior * 0.45 + measuredPrior * 0.55 : measuredPrior,
    lo,
    hi
  );
  // 6 档候选 + 评分搜索：低倍率/清晰图与高倍率/极软图都能覆盖，再由 1:1 成片预览定夺
  const rawSharpen = [
    prior * 0.45,
    prior * 0.7,
    prior * 0.9,
    prior * 1.1,
    prior * 1.35,
    Math.min(hi, Math.max(prior * 1.6, measuredPrior * 1.25)),
  ];
  const sharpens = [...new Set(rawSharpen.map((v) => round2(clamp(v, lo, hi))))];

  const noise = Number(metrics.noise) || 0;
  let denoises = [''];
  // 预览会先缩小，噪点估计比原图低约 1.5~2 倍；阈值放低到 4 避免漏掉真实带噪照片
  if (noise >= 9) denoises = ['', 'normal', 'strong'];
  else if (noise >= 4) denoises = ['', 'normal'];
  if (kind === 'document') denoises = denoises.filter((d) => d !== 'strong');

  // 局部对比只在低对比 / 偏暗 / 大片平坦区时尝试，且默认档位很轻（maxSlope 1~2）。
  // 人像/产品/文档只给最弱一档，预览评分会淘汰掉产生脏斑的候选。
  const contrast = Number(metrics.contrast);
  const lowContrast =
    (Number.isFinite(contrast) && contrast < 120) ||
    (Number.isFinite(Number(metrics.mean)) && Number(metrics.mean) < 70);
  const flatHeavy = Number(metrics.flat) > 0.65;
  let clahes = [0];
  if ((lowContrast || flatHeavy) && Number(metrics.flat) < 0.85) {
    clahes = kind === 'person' || kind === 'product' || kind === 'document' ? [0, 1] : [0, 1, 2];
  }

  /** @type {{sharpen:number, clahe:number, denoise:string}[]} */
  const out = [];
  for (const clahe of clahes) {
    for (const denoise of denoises) {
      for (const sharpen of sharpens) {
        out.push({ sharpen, clahe, denoise });
      }
    }
  }
  return out;
}

/** 单通道灰度预览执行补细节（与正式管线同一套算法） */
export async function renderGrayCandidate(gray, width, height, cand) {
  let p = sharp(gray, { raw: { width, height, channels: 1 } });
  const kernel = denoiseKernel(cand.denoise || '');
  if (kernel) p = p.median(kernel);
  const cp = claheParams(cand.clahe || 0);
  if (cp) p = p.clahe(cp);
  for (const sp of sharpenPasses(cand.sharpen || 0)) p = p.sharpen(sp);
  const res = await p.raw().toBuffer({ resolveWithObject: true });
  // libvips 可能把单通道输出保持 1 通道；防御性取灰度
  const ch = res.info.channels || 1;
  if (ch === 1) return res.data;
  const grayOut = Buffer.alloc(res.info.width * res.info.height);
  for (let i = 0; i < grayOut.length; i++) grayOut[i] = res.data[i * ch];
  return grayOut;
}

/**
 * 无参考综合评分：越大越好。
 * 不是凭空打分，而是对比处理前后同一张预览的像素统计：
 *  - 清晰度：拉普拉斯方差相对提升，收益递减（避免为了锐而锐）；
 *  - 噪声：全局噪声估计增加量惩罚；平坦区越多，噪声放大越不可接受；
 *  - 过冲/白边：强拉普拉斯响应（>160）占比增加惩罚；
 *  - 裁切：新增高光/暗部顶格像素惩罚；
 *  - 对比度：动态范围提升有小额奖励，避免画面灰闷。
 * @param {{sharpen?:number, clahe?:number, denoise?:string}} [cand]
 */
export function scoreCandidate(baseGray, outGray, width, height, baseStats, outStats, cand = {}) {
  const detailGain = (outStats.detail - baseStats.detail) / Math.max(10, baseStats.detail);
  const sharpReward = Math.min(0.9, Math.max(0, detailGain)) * 0.55;

  const noiseDelta = Math.max(0, outStats.noise - baseStats.noise);
  const noiseDrop = Math.max(0, baseStats.noise - outStats.noise);
  const flatFactor = 0.7 + 0.65 * clamp(baseStats.flat, 0, 1);
  const noisePenalty = (noiseDelta / Math.max(3, baseStats.noise)) * 1.55 * flatFactor;
  const noiseReward =
    baseStats.noise >= 4 ? (noiseDrop / Math.max(2.5, baseStats.noise)) * 0.42 : 0;

  const total = Math.max(1, width * height);
  let hardHalo = 0;
  let baseHard = 0;
  let overClip = 0;
  // 过冲统计：对比处理前后 |拉普拉斯| 超过 160 的像素，以及新增的顶格裁切像素
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const lb = 4 * baseGray[i] - baseGray[i - 1] - baseGray[i + 1] - baseGray[i - width] - baseGray[i + width];
      const lo = 4 * outGray[i] - outGray[i - 1] - outGray[i + 1] - outGray[i - width] - outGray[i + width];
      const ab = Math.abs(lb);
      const ao = Math.abs(lo);
      if (ab > 160) baseHard++;
      if (ao > 160 && ao > ab * 1.15) hardHalo++;
      const bv = baseGray[i];
      const ov = outGray[i];
      if ((ov <= 1 && bv > 6) || (ov >= 254 && bv < 249)) overClip++;
    }
  }
  const halos = Math.max(0, hardHalo - baseHard * 0.15) / total;
  const haloPenalty = halos * 28 + (overClip / total) * 12;

  const rangeGain = (outStats.contrast - baseStats.contrast) / Math.max(60, baseStats.contrast);
  const rangeReward = clamp(rangeGain, -0.25, 0.3) * 0.16;
  const clipDelta = Math.max(
    0,
    outStats.clippedDark + outStats.clippedBright - baseStats.clippedDark - baseStats.clippedBright
  );
  const clipPenalty = clipDelta * 8;

  // 轻微复杂度惩罚：同分时选更保守的参数，减少伪影与耗时
  const complexity =
    0.008 * (cand.sharpen || 0) +
    0.012 * (denoiseKernel(cand.denoise || '') ? 1 : 0) +
    0.01 * (cand.clahe || 0);

  return sharpReward - noisePenalty + noiseReward - haloPenalty - clipPenalty + rangeReward - complexity;
}

/**
 * 从灰度图与候选列表里跑预览搜索，返回最优参数
 * @param {Buffer} gray
 * @param {number} width
 * @param {number} height
 * @param {{sharpen:number, clahe:number, denoise:string}[]} candidates
 * @param {{baseStats?:any, signal?:AbortSignal}} [opts]
 */
export async function pickAdaptiveFinish(gray, width, height, candidates, { baseStats, signal } = {}) {
  const stats = baseStats || analyzeGray(gray, width, height);
  let best = null;
  const trail = [];
  for (const cand of candidates) {
    signal?.throwIfAborted?.();
    const out = await renderGrayCandidate(gray, width, height, cand);
    const outStats = analyzeGray(out, width, height);
    const score = round2(scoreCandidate(gray, out, width, height, stats, outStats, cand));
    trail.push({ ...cand, score, lapVar: outStats.lapVar, noise: outStats.noise });
    if (!best || score > best.score) best = { ...cand, score, outStats };
  }
  if (!best) {
    best = { sharpen: 0.4, clahe: 0, denoise: '', score: 0, outStats: stats };
  }
  return {
    sharpen: round2(best.sharpen),
    clahe: Number(best.clahe) || 0,
    denoise: best.denoise || '',
    score: round2(best.score),
    stats,
    outStats: best.outStats || stats,
    trail,
  };
}

/**
 * 解码一张预览灰度图：支持文件路径、Buffer，以及 raw RGB（分块超分的 raw 产物）。
 * @param {string|Buffer|{raw:Buffer,width:number,height:number}} input
 */
async function loadPreview(input, size = PROBE_SIZE, preview = 'fit') {
  const isRaw = input && typeof input === 'object' && !Buffer.isBuffer(input) && input.raw;
  const make = () =>
    isRaw
      ? sharp(input.raw, { raw: { width: input.width, height: input.height, channels: 3 } })
      : sharp(/** @type {string|Buffer} */ (input), { failOn: 'none' }).rotate();
  if (preview === 'crop') {
    // 后处理产物用 1:1 中央裁切：缩小整图会把放大插值/超分重建出来的软边和过冲一起抹掉，
    // 测出来的锐度就失真了。裁切预览反映的是最终像素的真实锐度与振铃。
    let mw = isRaw ? Number(input.width) : 0;
    let mh = isRaw ? Number(input.height) : 0;
    if (!mw || !mh) {
      const m = await make().metadata().catch(() => null);
      mw = Number(m?.width) || 0;
      mh = Number(m?.height) || 0;
      if (Number(m?.orientation) >= 5) {
        const tmp = mw;
        mw = mh;
        mh = tmp;
      }
    }
    const sw = Math.min(size, mw);
    const sh = Math.min(size, mh);
    if (sw >= 16 && sh >= 16) {
      const left = Math.max(0, Math.floor((mw - sw) / 2));
      const top = Math.max(0, Math.floor((mh - sh) / 2));
      const { data, info } = await make()
        .extract({ left, top, width: sw, height: sh })
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });
      return { gray: data, width: info.width, height: info.height };
    }
  }
  const { data, info } = await make()
    .greyscale()
    .resize(size, size, { fit: 'inside', withoutEnlargement: true })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { gray: data, width: info.width, height: info.height };
}

/**
 * 对外入口：逐图搜索最优补细节参数。
 * 任何一步失败都退回基于实测退化的保守基线（不会让增强任务因调参失败）。
 *
 * @param {object} [opts]
 * @param {string|Buffer|{raw:Buffer,width:number,height:number}} [opts.input] 待评估图像（原图或 AI 超分产物）
 * @param {string} [opts.kind] 内容类型
 * @param {Record<string, any>} [opts.metrics] 退化指标（缺省时由预览实测）
 * @param {'resample'|'ai'|'transformer'|'repair'} [opts.mode]
 * @param {number} [opts.baseSharpen] 模型风格先验
 * @param {number} [opts.shrink] 超分后被缩小的比例（>1 需要更强锐化补偿）
 * @param {'fit'|'crop'} [opts.preview] fit=整图缩放预览（原图评估）；crop=1:1 裁切（产物后处理评估）
 * @param {AbortSignal} [opts.signal]
 */
export async function tuneAdaptiveFinish({
  input,
  kind = 'other',
  metrics = {},
  mode = 'resample',
  baseSharpen = 0,
  shrink = 1,
  preview = 'fit',
  signal,
} = {}) {
  if (!input) {
    return { sharpen: 0.5, clahe: 0, denoise: '', adaptive: false, reason: '缺少预览输入，使用保守参数' };
  }
  const fallbackBase = planFinish({ kind, metrics });
  const fallback = {
    sharpen: fallbackBase.sharpen,
    clahe: fallbackBase.clahe,
    denoise: fallbackBase.denoise || '',
    adaptive: false,
    reason: '调参预览失败，按内容类型与退化度量兜底',
  };
  try {
    signal?.throwIfAborted?.();
    const { gray, width, height } = await loadPreview(input, PROBE_SIZE, preview);
    if (width < 16 || height < 16) return fallback;
    const stats = analyzeGray(gray, width, height);
    // 预览实测指标优先于调用方传入的粗略度量，保证参数跟着当前这张（或这一步产物）走
    const merged = { ...metrics, ...stats };
    let candidates = buildCandidates({ kind, metrics: merged, mode, baseSharpen });
    // 超分结果被缩小过：把候选锐化整体上调一些，实际补偿仍由 sharpenPasses 的 shrink 负责
    if (Number(shrink) > 1.05) {
      candidates = candidates.map((c) => ({
        ...c,
        sharpen: round2(clamp(c.sharpen * (1 + Math.min(0.25, (Number(shrink) - 1) * 0.15)), 0.1, 1.6)),
      }));
    }
    const picked = await pickAdaptiveFinish(gray, width, height, candidates, { baseStats: stats, signal });
    // 细搜：在粗选锐化值附近做连续微调（±5%/±10%），避免不同软硬程度的成片落到同一档位
    let best = picked;
    const kindForCap = kind || 'other';
    const cap = {
      document: 0.5,
      anime: 1.25,
      person: 1.2,
      landscape: 1.6,
      product: 1.45,
      food: 1.35,
      animal: 1.4,
      architecture: 1.55,
      other: 1.55,
    }[kindForCap] ?? 1.45;
    const fineCap = cap * (Number(merged.flat) > 0.7 ? 0.85 : 1);
    const fine = [...new Set(
      [0.9, 0.95, 1.05, 1.1].map((f) =>
        round2(clamp(picked.sharpen * f, kindForCap === 'document' ? 0.12 : 0.15, fineCap))
      )
    )].filter((v) => v !== picked.sharpen);
    for (const sharpen of fine) {
      signal?.throwIfAborted?.();
      const cand = { sharpen, clahe: picked.clahe, denoise: picked.denoise };
      const out = await renderGrayCandidate(gray, width, height, cand);
      const outStats = analyzeGray(out, width, height);
      const score = round2(
        scoreCandidate(gray, out, width, height, stats, outStats, cand)
      );
      picked.trail.push({ ...cand, score, lapVar: outStats.lapVar, noise: outStats.noise });
      if (score > best.score) {
        best = { ...picked, sharpen, clahe: picked.clahe, denoise: picked.denoise, score, outStats };
      }
    }
    const parts = [];
    parts.push(`预览实测：清晰度 ${stats.lapVar}，噪声 ${stats.noise}，动态范围 ${stats.contrast}`);
    parts.push(
      `选中：锐化 ${best.sharpen}${best.denoise ? ` / 去噪 ${best.denoise}` : ''}${best.clahe ? ` / 局部对比 ${best.clahe}` : ''}`
    );
    return {
      sharpen: round2(best.sharpen),
      clahe: Number(best.clahe) || 0,
      denoise: best.denoise || '',
      adaptive: true,
      score: best.score,
      stats,
      outStats: best.outStats,
      trail: picked.trail,
      reason: parts.join('；'),
    };
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) throw err;
    console.warn('[enhance] 逐图调参失败，使用兜底参数：', err?.message || err);
    return fallback;
  }
}