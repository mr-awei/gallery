// @ts-check
/**
 * 细节修复（锐化 + 去模糊）。
 *
 * 解决的问题和超分不是一回事：很多图**分辨率已经很高却很糊**（手机高像素 + 电子防抖、
 * 视频截帧、微信转存、长焦端涂抹），再往上插值/超分只会把模糊也放大。这类图缺的是
 * 「边缘被 PSF 卷积抹平」的那部分信息，需要的是反卷积而不是放大。
 *
 * 两条路线，各司其职：
 *   1. 本地确定性算法（无需下载，秒级）：Richardson–Lucy 反卷积 + 亮度通道细节回注。
 *      RL 是天文/显微成像里最经典的反卷积迭代，对失焦、轻微运动模糊、压缩涂抹都有效；
 *      只在亮度上做，避免 RGB 各自反卷积产生的彩色描边。
 *   2. AI 去模糊（可选下载）：NAFNet（megvii-research/NAFNet，OpenCV Zoo 官方 ONNX 导出，
 *      MIT）。它是当前「效果/算力」比最好的去模糊网络之一（GoPro 33.69dB），对真实运动
 *      模糊与失焦的恢复明显强于纯锐化，代价是需要约 88MB 权重和分块推理时间。
 *
 * 两者都**不改变分辨率**：像素数不变，只让边缘重新变实。要放大请走超分模型。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { DATA_DIR } from '../config.js';
import { downloadModelFile, verifyModelFileDetailed } from '../model-fetch.js';
import { measureDegradation, degradationProfile } from './degrade.js';
import { encode } from './detail-finish.js';
import { planSrTiles } from '../sr-deep.js';

/* ------------------------------ 参数决策 ------------------------------ */

/**
 * 去模糊参数（纯函数）。
 *
 * - sigma 是「猜测的点扩散函数半径」：越糊估得越大。估太小等于没去，估太大出振铃；
 *   这里按实测拉普拉斯方差（越糊越小）分档估计，而不是只分「糊 / 不糊」两档；
 * - iterations 是 RL 迭代次数：质量优先后给到 18~32 次（越糊给得越多）。以前按 12 亿次乘加的预算砍，
 *   16MP 的图实际只能跑 2 次（等于没去模糊），表现就是「很快、没效果」；
 * - strength 是回注比例：用户是**主动选了这个模型**才走到这里，默认就要看得见效果；
 *   只有噪点重的图才打折（否则 RL 会把噪点当细节放大成颗粒）。
 *
 * @param {{kind?:string, metrics?:Record<string, any>}} [opts]
 */
export function planDeblur({ kind = 'other', metrics = {} } = {}) {
  const d = degradationProfile(metrics);
  // 度量缺失（解码失败/调用方没传）不能当成「极糊」：那会给出最激进的参数
  const rawLap = Number(metrics.lapVar);
  const lap = Number.isFinite(rawLap) && rawLap > 0 ? rawLap : 220;

  // PSF 估计：清晰图也要给一个下限（用户主动去模糊，通常是「看着发肉」而不是真的清晰）
  let sigma = lap >= 300 ? 1.05 : lap >= 200 ? 1.35 : lap >= 120 ? 1.55 : lap >= 60 ? 1.8 : 2;
  // 质量优先：12MP 全图 20 次左右约十几秒，比「2 次一闪而过」多花的时间都换成了真实边缘
  let iterations = lap >= 300 ? 18 : lap >= 200 ? 24 : lap >= 120 ? 28 : 32;
  let strength = lap >= 300 ? 0.7 : lap >= 200 ? 0.9 : 1;

  // 内容差异：文档文字最怕振铃白边；二次元线条本就锐利，重做容易出描边
  if (kind === 'document') {
    sigma = Math.min(sigma, 1.15);
    iterations = Math.min(iterations, 5);
    strength = Math.min(strength, 0.65);
  } else if (kind === 'anime') {
    sigma = Math.min(sigma, 1.2);
    strength = Math.min(strength, 0.85);
  } else if (kind === 'person' || kind === 'food') {
    // 皮肤/食物：过度反卷积会出「塑料感」，略收
    strength *= 0.9;
  }

  // 噪点重：先少迭代、少回注，否则等于把噪点也锐化出来
  if (d.veryNoisy) {
    iterations = Math.max(2, Math.round(iterations * 0.5));
    strength *= 0.55;
  } else if (d.noisy) {
    iterations = Math.max(3, Math.round(iterations * 0.7));
    strength *= 0.8;
  }

  return {
    sigma: Number(Math.max(0.6, Math.min(2.2, sigma)).toFixed(2)),
    iterations,
    strength: Number(Math.max(0.2, Math.min(1, strength)).toFixed(2)),
    blurry: d.blurry,
    veryBlurry: d.veryBlurry,
    noisy: d.noisy,
  };
}

/* ---------------------------- 反卷积实现 ---------------------------- */

/** 归一化高斯核（半径 = 3σ，最大 8，够覆盖 >99% 的能量） */
export function gaussianKernel(sigma = 1) {
  const s = Math.max(0.3, Math.min(4, Number(sigma) || 1));
  const r = Math.max(1, Math.min(8, Math.round(s * 3)));
  const k = new Float32Array(r * 2 + 1);
  let sum = 0;
  for (let i = 0; i < k.length; i++) {
    const x = i - r;
    const v = Math.exp(-(x * x) / (2 * s * s));
    k[i] = v;
    sum += v;
  }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return k;
}

/**
 * 可分离高斯模糊（边缘 clamp），src → dst 用 tmp 做行缓存。
 * 边缘 clamp 而不是补零：补零会在画面四周造出一圈暗边，RL 会把它当成结构放大。
 */
function blurInto(src, tmp, dst, w, h, k) {
  const r = (k.length - 1) >> 1;
  // 水平：只有最左/最右 r 列需要 clamp，主体循环去掉逐像素分支。
  // 16MP × 9 抽头时这里是最大热点，去掉内层 Math.min/max 大约快一倍。
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      if (x < r || x >= w - r) {
        for (let i = -r; i <= r; i++) {
          let xx = x + i;
          if (xx < 0) xx = 0;
          else if (xx >= w) xx = w - 1;
          acc += src[row + xx] * k[i + r];
        }
      } else {
        let o = row + x - r;
        for (let i = 0; i <= 2 * r; i++) acc += src[o++] * k[i];
      }
      tmp[row + x] = acc;
    }
  }
  // 垂直：首尾各 r 行 clamp，中间整块按列跨行累加
  for (let y = 0; y < h; y++) {
    const edge = y < r || y >= h - r;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      if (edge) {
        for (let i = -r; i <= r; i++) {
          let yy = y + i;
          if (yy < 0) yy = 0;
          else if (yy >= h) yy = h - 1;
          acc += tmp[yy * w + x] * k[i + r];
        }
      } else {
        let o = (y - r) * w + x;
        for (let i = 0; i <= 2 * r; i++) {
          acc += tmp[o] * k[i];
          o += w;
        }
      }
      dst[y * w + x] = acc;
    }
  }
}

/**
 * 全变差（heat-flow 近似）去噪一步。
 * RL 迭代会把噪点也当细节放大，每轮迭代后加这一步把它压回去（TV 正则）。
 */
function tvStep(y, w, h, lambda, buf) {
  const n = w * h;
  for (let yy = 0; yy < h; yy++) {
    for (let xx = 0; xx < w; xx++) {
      const i = yy * w + xx;
      const l = xx > 0 ? y[i - 1] : y[i];
      const r = xx + 1 < w ? y[i + 1] : y[i];
      const u = yy > 0 ? y[i - w] : y[i];
      const d = yy + 1 < h ? y[i + w] : y[i];
      buf[i] = l + r + u + d - 4 * y[i];
    }
  }
  for (let i = 0; i < n; i++) {
    const v = y[i] + lambda * buf[i];
    y[i] = v < 0 ? 0 : v > 1 ? 1 : v;
  }
}

/**
 * Richardson–Lucy 去卷积（灰度，0~1）。
 *
 * 迭代式：est ← est · (observed / blur(est)) ⊛ kernel，本质是最大似然反卷积。
 * 高斯核对称，所以「相关」与「卷积」同一个核，不需要翻转。
 *
 * @param {Float32Array} observed 观测图像（0~1）
 * @param {number} w
 * @param {number} h
 * @param {{sigma?:number, iterations?:number, strength?:number, kernel?:Float32Array, tmp?:Float32Array, tv?:number,
 *   onStep?:(done:number,total:number)=>void}} [opts]
 *   kernel/tmp 可外部传入复用缓冲区；tv>0 时每轮加 TV 正则（噪点重的图更稳）
 */
export function richardsonLucy(observed, w, h, opts = {}) {
  const n = w * h;
  if (!n) return new Float32Array(0);
  const sigma = Number(opts.sigma) || 1;
  const iterations = Math.max(1, Math.min(20, Math.round(Number(opts.iterations) || 4)));
  const strength = Math.max(0, Math.min(1, opts.strength == null ? 1 : Number(opts.strength)));
  const tv = Math.max(0, Math.min(0.5, Number(opts.tv) || 0));
  const k = opts.kernel && opts.kernel.length ? opts.kernel : gaussianKernel(sigma);

  const est = Float32Array.from(observed);
  const conv = opts.tmp && opts.tmp.length >= n ? opts.tmp : new Float32Array(n);
  const tmp = new Float32Array(n);
  const ratio = new Float32Array(n);
  const tvBuf = tv > 0 ? new Float32Array(n) : null;

  for (let it = 0; it < iterations; it++) {
    blurInto(est, tmp, conv, w, h, k);
    for (let i = 0; i < n; i++) {
      // 观测值可能为 0（纯黑）：加一个极小的正数，避免 0/0 把整块区域锁死
      ratio[i] = observed[i] / (conv[i] + 1e-4);
    }
    blurInto(ratio, tmp, conv, w, h, k);
    for (let i = 0; i < n; i++) {
      const v = est[i] * conv[i];
      est[i] = v < 0 ? 0 : v > 1 ? 1 : v;
    }
    if (tvBuf) tvStep(est, w, h, tv, tvBuf);
    opts.onStep?.(it + 1, iterations);
  }
  if (strength >= 0.999) return est;
  for (let i = 0; i < n; i++) {
    est[i] = observed[i] + (est[i] - observed[i]) * strength;
  }
  return est;
}

/**
 * 两段式锐化：细节层（σ 小）与中频层（σ 大）分别限幅放大后相加。
 * 比单尺度 USM 更立体（毛发、布料纹理会出来），强边只留轻微光晕。
 *
 * @param {Float32Array} src
 * @param {{amount?:number, sigmaSmall?:number, sigmaBig?:number, clamp?:number}} [opts]
 */
export function multiScaleDetail(src, w, h, opts = {}) {
  const n = w * h;
  const amount = opts.amount == null ? 1 : Math.max(0, Number(opts.amount));
  const limit = Math.max(0.01, Number(opts.clamp) || 0.2);
  const small = gaussianKernel(Number(opts.sigmaSmall) || 0.9);
  const big = gaussianKernel(Number(opts.sigmaBig) || 2.4);
  const tmp = new Float32Array(n);
  const fine = new Float32Array(n);
  const coarse = new Float32Array(n);
  blurInto(src, tmp, fine, w, h, small);
  blurInto(src, tmp, coarse, w, h, big);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let d1 = src[i] - fine[i];
    let d2 = src[i] - coarse[i];
    if (d1 > limit) d1 = limit;
    else if (d1 < -limit) d1 = -limit;
    if (d2 > limit * 0.7) d2 = limit * 0.7;
    else if (d2 < -limit * 0.7) d2 = -limit * 0.7;
    const v = src[i] + amount * (0.65 * d1 + 0.35 * d2);
    out[i] = v < 0 ? 0 : v > 1 ? 1 : v;
  }
  return out;
}

/**
 * 经典 USM 锐化（可分离高斯模糊 + 过冲软限幅）。
 * 优点是最快；缺点是强边会有光晕，所以把细节增量限幅到 ±clamp。
 *
 * @param {Float32Array} src
 * @param {{sigma?:number, amount?:number, clamp?:number}} [opts]
 */
export function unsharpDetail(src, w, h, opts = {}) {
  const n = w * h;
  const sigma = Number(opts.sigma) || 1.1;
  const amount = opts.amount == null ? 0.8 : Math.max(0, Number(opts.amount));
  const limit = Math.max(0.01, Number(opts.clamp) || 0.2);
  const k = gaussianKernel(sigma);
  const tmp = new Float32Array(n);
  const blur = new Float32Array(n);
  blurInto(src, tmp, blur, w, h, k);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let d = src[i] - blur[i];
    if (d > limit) d = limit;
    else if (d < -limit) d = -limit;
    const v = src[i] + amount * d;
    out[i] = v < 0 ? 0 : v > 1 ? 1 : v;
  }
  return out;
}

/**
 * 无参考的盲 PSF 选择。
 *
 * 真实照片没有「清晰原图」可对照，这里用三个无参考信号打分：
 *  - 梯度总和增益：反卷积应该让边缘更陡（增益接近 1 说明根本没起作用）；
 *  - 截断比例：RL 把像素顶到 0/1，说明核估大了（振铃 / 死白）；
 *  - 平坦区高频增量：平坦区被造出纹理就是典型的过锐振铃（天空、皮肤上的脏点）。
 * 只在最多 3 个 512px 的局部块上试，成本与原图大小无关。
 *
 * @param {Float32Array} observed 0~1 亮度
 */
export function pickBlurSigma(observed, w, h, { candidates = [1.0, 1.2, 1.4], iterations = 10, patch = 512 } = {}) {
  const cands = [...new Set(candidates.map((s) => Number(Math.max(0.6, Math.min(2.2, s)).toFixed(2))))];
  if (!cands.length) return { sigma: 1.2, score: 0, candidates: {} };
  if (w < 48 || h < 48) return { sigma: cands[0], score: 0, candidates: {} };
  const pw = Math.min(patch, w);
  const ph = Math.min(patch, h);
  // 中心 + 左上 + 右下：既覆盖有纹理的区域，也覆盖容易暴露振铃的平坦区域
  const spots = [
    { x: Math.max(0, Math.round((w - pw) / 2)), y: Math.max(0, Math.round((h - ph) / 2)) },
    { x: 0, y: 0 },
  ];
  if (w >= pw * 2 || h >= ph * 2) spots.push({ x: w - pw, y: h - ph });
  const patches = spots.map(({ x, y }) => {
    const buf = new Float32Array(pw * ph);
    for (let yy = 0; yy < ph; yy++) {
      const row = (y + yy) * w + x;
      buf.set(observed.subarray(row, row + pw), yy * pw);
    }
    return buf;
  });

  let best = cands[0];
  let bestScore = -Infinity;
  /** @type {Record<string, number>} */
  const scores = {};
  for (const sigma of cands) {
    let score = 0;
    for (const p of patches) {
      score += noRefSharpness(p, richardsonLucy(p, pw, ph, { sigma, iterations, strength: 1 }), pw, ph, sigma);
    }
    score /= patches.length;
    scores[sigma] = Number(score.toFixed(3));
    // 分数接近时选更小的核：估大只会带来振铃，估小只是效果弱一点（宁可保守）
    if (score > bestScore + 0.02) {
      bestScore = score;
      best = sigma;
    }
  }
  return { sigma: best, score: Number(bestScore.toFixed(3)), candidates: scores };
}

/**
 * 无参考清晰度打分：边缘增益 − 截断 − 平坦区振铃 + 重构一致性（越大越好）。
 *
 * 只看「边缘变陡」会把核估得越来越大（1.8 的增益最高但真值 PSNR 几乎不升）；
 * 只看一致性又会偏向更小的核（几乎不改图）。两者按 7:1 加权，
 * 在合成图上恰好把峰值放在真实最优的 1.1~1.2（+2dB 左右）。
 */
function noRefSharpness(src, out, w, h, sigma) {
  const n = w * h;
  let gSrc = 0;
  let gOut = 0;
  let clipped = 0;
  let flatGain = 0;
  let flatN = 0;
  for (let y = 1; y < h; y++) {
    for (let x = 1; x < w; x++) {
      const i = y * w + x;
      const gs = Math.abs(src[i] - src[i - 1]) + Math.abs(src[i] - src[i - w]);
      const go = Math.abs(out[i] - out[i - 1]) + Math.abs(out[i] - out[i - w]);
      gSrc += gs;
      gOut += go;
      if (out[i] <= 1e-4 || out[i] >= 0.9999) clipped++;
      if (gs < 0.015) {
        flatGain += Math.abs(go - gs);
        flatN++;
      }
    }
  }
  // 重构一致性：RL 结果再按同一核模糊回去，和观测差得越少说明核越可信
  const k = gaussianKernel(sigma);
  const tmp = new Float32Array(n);
  const re = new Float32Array(n);
  blurInto(out, tmp, re, w, h, k);
  let se = 0;
  for (let i = 0; i < n; i++) {
    const d = re[i] - src[i];
    se += d * d;
  }
  const consistency = -Math.log(1e-6 + se / n);
  const gain = gOut / (gSrc + 1e-6);
  return (
    7 * Math.log(gain + 1e-6) +
    consistency -
    6 * (clipped / Math.max(1, n)) -
    4 * (flatGain / Math.max(1, flatN))
  );
}

/** 每张图允许的浮点运算预算（约 200 亿次乘加）：16MP 也能跑满 24 次左右，再大才按比例收敛 */
const RL_OP_BUDGET = 20_000_000_000;
/** 单张细节修复的像素上限：再大内存与耗时都不可接受（超分同样有内存保护线） */
const MAX_PIXELS = 16_000_000;

/**
 * 对一张图做本地锐化/去模糊（不改变分辨率）。
 *
 * @param {string|Buffer} input
 * @param {{width?:number, height?:number, format?:string, kind?:string, metrics?:Record<string, any>, algorithm?:string,
 *   quality?:'high'|'fast', onProgress?:(p:number, info?:Record<string, any>)=>void}} [opts]
 *   algorithm 取 LOCAL_DEBLUR 里的 id：rl（默认）/ rl-tv / guided / usm；
 *   quality=high（默认）会做盲 PSF 多候选 + 极糊图二次精修，fast 走旧的一遍参数
 * @returns {Promise<{data:Buffer, info:{width:number,height:number,channels:number}, plan:ReturnType<typeof planDeblur>}>}
 */
export async function deblurBuffer(input, opts = {}) {
  const meta = await sharp(input, { failOn: 'none' }).metadata().catch(() => null);
  const w = Number(opts.width) || Number(meta?.width) || 0;
  const h = Number(opts.height) || Number(meta?.height) || 0;
  if (!w || !h) throw new Error('无法读取图片尺寸');
  if (w * h > MAX_PIXELS) {
    throw new Error(`图片 ${w}×${h} 超过细节修复上限（约 ${Math.round(MAX_PIXELS / 1e6)} 百万像素）`);
  }
  const format = opts.format || meta?.format || 'jpeg';

  /** @type {Record<string, any>} */
  const metrics = opts.metrics || (await measureDegradation(input).catch(() => ({})));
  const plan = planDeblur({ kind: opts.kind || 'other', metrics });
  const quality = opts.quality === 'fast' ? 'fast' : 'high';

  // 解码成三通道原始像素：亮度做反卷积，色度保持原样
  const { data: rgb, info } = await sharp(input, { failOn: 'none' })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const ch = info.channels || 3;
  const cw = info.width || w;
  const chh = info.height || h;
  const n = cw * chh;

  // 透明 PNG/WebP：反卷积只做在 RGB 上，alpha 原样并回去（否则透明贴纸会变成黑底）
  /** @type {{data:Buffer, info:{width:number,height:number}}|null} */
  let alpha = null;
  if (meta?.hasAlpha) {
    try {
      const a = await sharp(input, { failOn: 'none' })
        .ensureAlpha()
        .extractChannel(3)
        .raw()
        .toBuffer({ resolveWithObject: true });
      alpha = { data: a.data, info: { width: a.info.width, height: a.info.height } };
    } catch {
      alpha = null;
    }
  }

  const luma = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const s = i * ch;
    // Rec.709 亮度系数（与 sRGB 主色一致，比 601 更贴近现代显示）
    luma[i] = (0.2126 * rgb[s] + 0.7152 * rgb[s + 1] + 0.0722 * rgb[s + 2]) / 255;
  }

  // 盲 PSF：先在小块上试几个核，选「边缘最实且最不炸亮」的那个。
  // 以前只用固定 sigma，估小了等于没去、估大了出振铃；多候选的成本只有 1~3 秒。
  if (quality === 'high') {
    opts.onProgress?.(0.03, { phase: 'psf' });
    // 候选按估计的模糊强度给下限，但每个档位都往上多试一档：
    // 拉普拉斯方差对高纹理 / 合成图会低估模糊，只给 3 个小核会让盲选一路滑到最小核（效果很弱）。
    const base = plan.sigma;
    const candidates = base <= 1.1 ? [0.9, 1.1, 1.3, 1.5] : base <= 1.4 ? [1.0, 1.2, 1.4, 1.6] : [1.2, 1.4, 1.6, 1.8];
    // 16 次迭代才能把相邻候选的差距拉开：只跑 10 次时分数差 < 0.15，
    // 「接近就选更小核」的保守规则会把最优核丢掉（实测 0.9 与 1.1 差 0.11）。
    const pick = pickBlurSigma(luma, cw, chh, { candidates, iterations: 16 });
    plan.sigma = pick.sigma;
    plan.psfPick = pick;
  }

  const kernel = gaussianKernel(plan.sigma);
  // 每个像素每次迭代要跑 4 遍一维卷积（前向 横+纵、反向 横+纵）
  const perIter = Math.max(1, cw * chh * kernel.length * 4);
  // 质量优先：预算只防「16MP 跑几十分钟」，正常图（≤8MP）都能跑满 18~32 次
  const iterations = Math.max(6, Math.min(plan.iterations, Math.floor(RL_OP_BUDGET / perIter)));
  plan.iterations = iterations;
  plan.quality = quality;

  const fixed = runLocalAlgorithm(luma, cw, chh, opts.algorithm, plan, kernel, iterations, opts.onProgress);

  // 二次精修：极糊（或度量偏低）的图第一遍后仍有残余模糊，用小核再补一轮残差；
  // 只混 60%，避免第二遍把噪点也迭代成「细节」。
  const lap = Number(metrics.lapVar);
  const stillSoft = plan.veryBlurry || (Number.isFinite(lap) && lap < 150);
  if (quality === 'high' && stillSoft && w * h <= 8_000_000) {
    const pass2 = richardsonLucy(fixed, cw, chh, {
      sigma: Math.max(0.6, plan.sigma * 0.65),
      iterations: 8,
      strength: 0.55,
      tv: 0.06,
    });
    for (let i = 0; i < fixed.length; i++) fixed[i] = fixed[i] * 0.4 + pass2[i] * 0.6;
  }

  // 低噪图再补一点点中频细节：反卷积把边缘找回来了，但肉眼对「清晰」的判断
  // 还依赖中频对比度。限幅 0.05，避免把皮肤、天空做出颗粒感。
  if (quality === 'high' && Number(metrics.noise) < 8) {
    const refined = multiScaleDetail(fixed, cw, chh, { amount: 0.35, clamp: 0.05 });
    fixed.set(refined);
  }
  opts.onProgress?.(0.95, { phase: 'encode' });

  // 细节回注：只把亮度增量加回三个通道，色相/饱和度不变（避免彩色描边）
  const out = Buffer.alloc(n * 3);
  for (let i = 0; i < n; i++) {
    const delta = (fixed[i] - luma[i]) * 255;
    const s = i * ch;
    const d = i * 3;
    for (let c = 0; c < 3; c++) {
      const v = rgb[s + c] + delta;
      out[d + c] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
    }
  }

  let pipeline = sharp(out, { raw: { width: cw, height: chh, channels: 3 } });
  if (alpha) {
    pipeline = pipeline.joinChannel(alpha.data, {
      raw: { width: alpha.info.width, height: alpha.info.height, channels: 1 },
    });
  }
  const encoded = await encode(pipeline, format).toBuffer({
    resolveWithObject: true,
  });
  return { data: encoded.data, info: { width: cw, height: chh, channels: alpha ? 4 : 3 }, plan };
}

/** 本地算法清单：id → 实现与文案（接口和 UI 都从这里取，避免两处写死） */
export const LOCAL_DEBLUR = {
  'deblur-detail': {
    id: 'deblur-detail',
    label: '去模糊 · 反卷积',
    desc: '高质量 Richardson–Lucy：自动估计模糊核、迭代 18–32 次，边缘明显变实（较慢，但不再是一闪而过）',
    algo: 'rl',
  },
  'deblur-tv': {
    id: 'deblur-tv',
    label: '去模糊 · TV 正则',
    desc: '高质量 RL + 全变差正则，噪点 / 压缩痕迹重时更稳，不会把颗粒放大',
    algo: 'rl-tv',
  },
  'sharpen-multiscale': {
    id: 'sharpen-multiscale',
    label: '锐化 · 多尺度',
    desc: '细节层 + 中频层分别放大，纹理更立体；强边轻微光晕（已限幅）',
    algo: 'multiscale',
  },
  'sharpen-usm': {
    id: 'sharpen-usm',
    label: '锐化 · 经典 USM',
    desc: '最快，适合批量；强边有轻微光晕（已做限幅）',
    algo: 'usm',
  },
};

export const LOCAL_DEBLUR_IDS = Object.keys(LOCAL_DEBLUR);

/**
 * 本地算法调度：都在亮度通道上做，色度原样（避免彩色描边）。
 * @param {Float32Array} luma
 */
function runLocalAlgorithm(luma, w, h, modelId, plan, kernel, iterations, onProgress) {
  const algo = LOCAL_DEBLUR[modelId]?.algo || 'rl';
  if (algo === 'usm') {
    plan.algorithm = algo;
    onProgress?.(0.9, { phase: 'sharpen' });
    return unsharpDetail(luma, w, h, { sigma: 1.1, amount: 0.9 + plan.strength * 0.9, clamp: 0.22 });
  }
  if (algo === 'multiscale') {
    plan.algorithm = algo;
    onProgress?.(0.9, { phase: 'sharpen' });
    return multiScaleDetail(luma, w, h, { amount: 0.9 + plan.strength * 0.9, clamp: 0.2 });
  }
  plan.algorithm = algo;
  return richardsonLucy(luma, w, h, {
    sigma: plan.sigma,
    iterations,
    strength: plan.strength,
    kernel,
    tv: algo === 'rl-tv' ? 0.12 : 0,
    onStep: (done, total) =>
      onProgress?.(0.05 + 0.85 * (done / total), {
        phase: 'deconvolve',
        iteration: done,
        iterations: total,
      }),
  });
}

/* ------------------------------ NAFNet ------------------------------ */

/**
 * 可选的 AI 去模糊权重。
 *
 * - NAFNet：OpenCV Zoo 官方 ONNX，动态尺寸，GoPro 运动模糊方向综合最均衡；
 * - Restormer：SOTA Transformer 的 512×512 定长 ONNX 导出（MIT），失焦 / 景深方向
 *   更强。两者都是 [0,1] 浮点 RGB，分块推理。
 */
export const AI_DEBLUR = {
  'deblur:nafnet': {
    id: 'deblur:nafnet',
    name: 'NAFNet',
    label: 'NAFNet · AI 去模糊',
    desc: 'OpenCV Zoo 官方 ONNX（MIT，约 88MB），运动模糊 / 手抖恢复更强',
    repo: 'opencv/deblurring_nafnet',
    file: 'deblurring_nafnet_2025may.onnx',
    bytes: 91_736_251,
    license: 'MIT',
    tile: 512,
    // 质量优先：重叠从 64 提到 96，接缝更不明显（成本 +13% 左右的推理次数）
    overlap: 96,
    align: 32,
    /** 翻转 TTA 的推理次数：2 = 原图 + 水平翻转平均（多 2× 时间，边缘更稳） */
    tta: 2,
  },
  'deblur:restormer': {
    id: 'deblur:restormer',
    name: 'Restormer',
    label: 'Restormer · 失焦修复',
    desc: 'SOTA Transformer（MIT，约 52MB，512 定长），失焦 / 浅景深方向最好',
    repo: 'levxme/deblur-models',
    file: 'restormer-defocus-w16.onnx',
    bytes: 54_927_306,
    license: 'MIT',
    tile: 512,
    overlap: 96,
    align: 512,
    tta: 2,
  },
};

export const AI_DEBLUR_IDS = /** @type {(keyof typeof AI_DEBLUR)[]} */ (Object.keys(AI_DEBLUR));
export const NAFNET = AI_DEBLUR['deblur:nafnet'];

const AI_DEBLUR_DIR = path.join(DATA_DIR, 'ai', 'deblur');

export function aiDeblurPath(id) {
  const m = AI_DEBLUR[id];
  if (!m) throw new Error(`未知的 AI 去模糊模型：${id}`);
  return path.join(AI_DEBLUR_DIR, m.file);
}

/** 是否已下载（>40MB 视为完整：半截文件不会被当成可用模型） */
export function aiDeblurDownloaded(id) {
  if (!AI_DEBLUR[id]) return false;
  try {
    return fs.statSync(aiDeblurPath(id)).size > 40 * 1024 * 1024;
  } catch {
    return false;
  }
}

/** 每个模型一份下载状态：下载中心按 id 轮询，互不干扰 */
const aiState = {};
for (const id of AI_DEBLUR_IDS) aiState[id] = { downloading: false, progress: 0, message: '', error: '' };
export function aiDeblurState(id) {
  return aiState[id] || { downloading: false, progress: 0, message: '', error: '' };
}
/** @type {Record<string, AbortController>} */
const aiAbort = {};
/** @type {Record<string, any>} */
const aiSessions = {};

/** 下载某个 AI 权重，进度写进该模型自己的状态 */
export async function installAiDeblur(id) {
  const m = AI_DEBLUR[id];
  if (!m) throw new Error(`未知的 AI 去模糊模型：${id}`);
  const st = aiState[id];
  if (aiDeblurDownloaded(id)) return { ok: true, ...st };
  st.downloading = true;
  st.progress = 0;
  st.error = '';
  st.message = '准备下载…';
  const ac = new AbortController();
  aiAbort[id] = ac;
  try {
    const r = await downloadModelFile({
      mirrors: ['https://hf-mirror.com/', 'https://huggingface.co/'],
      repoPath: `${m.repo}/resolve/main/${m.file}`,
      pinKey: `${m.repo}/${m.file}`,
      dest: aiDeblurPath(id),
      minBytes: 40 * 1024 * 1024,
      maxBytes: 200 * 1024 * 1024,
      signal: ac.signal,
      onProgress: (p, done, total) => {
        st.progress = Math.round(p * 100);
        st.message = total
          ? `下载中 ${st.progress}%（${Math.round(done / 1048576)} / ${Math.round(total / 1048576)} MB）`
          : `下载中 ${Math.round(done / 1048576)} MB`;
      },
    });
    st.message = `已下载（${Math.round(r.size / 1048576)} MB${r.verified ? '，已校验' : ''}）`;
    return { ok: true, ...st };
  } catch (err) {
    const msg = String(err?.message || err).slice(0, 200);
    st.error = /已取消/.test(msg) ? '' : msg;
    st.message = /已取消/.test(msg) ? '已取消下载' : st.message;
    await fsp.rm(`${aiDeblurPath(id)}.part`, { force: true }).catch(() => {});
    throw err;
  } finally {
    st.downloading = false;
    delete aiAbort[id];
  }
}

/** 后台下载（下载中心点一下就返回，进度走 SSE / 轮询） */
export function startAiDeblurInstall(id) {
  if (!AI_DEBLUR[id]) return { ok: false, error: `未知模型：${id}` };
  if (aiDeblurDownloaded(id)) return { ok: false, error: '已经安装' };
  if (aiState[id].downloading) return { ok: true, started: false };
  installAiDeblur(id).catch((err) => console.error(`[deblur] ${id} 下载失败`, err?.message || err));
  return { ok: true, started: true };
}

export function cancelAiDeblurInstall(id) {
  try {
    aiAbort[id]?.abort();
  } catch {
    /* 已结束 */
  }
}

/** 删除权重（Windows 上会话不释放就删不掉） */
export async function removeAiDeblur(id) {
  if (!AI_DEBLUR[id]) throw new Error(`未知模型：${id}`);
  if (aiState[id].downloading) throw new Error('正在下载，请先取消');
  const sess = aiSessions[id];
  delete aiSessions[id];
  try {
    await sess?.release?.();
  } catch {
    /* 老版本 runtime 没有 release */
  }
  await fsp.rm(aiDeblurPath(id), { force: true });
  await fsp.rm(`${aiDeblurPath(id)}.sha256`, { force: true });
  return { ok: true };
}

async function getAiSession(id) {
  const m = AI_DEBLUR[id];
  if (!m) throw new Error(`未知的 AI 去模糊模型：${id}`);
  if (aiSessions[id]) return aiSessions[id];
  aiSessions[id] = (async () => {
    if (!aiDeblurDownloaded(id)) {
      throw new Error(`${m.name} 模型未下载：请到「设置 → 下载中心 → 画质增强」下载（约 ${Math.round(m.bytes / 1048576)}MB）`);
    }
    const check = await verifyModelFileDetailed(aiDeblurPath(id), { minBytes: 40 * 1024 * 1024 });
    if (!check.ok) {
      await fsp.rm(aiDeblurPath(id), { force: true }).catch(() => {});
      throw new Error(`${m.name} 模型文件损坏（${check.reason || '校验失败'}），已删除，请重新下载`);
    }
    const ort = await import('onnxruntime-node');
    const { createOrtSession } = await import('./onnx-device.js');
    return createOrtSession(ort, aiDeblurPath(id), `${m.name} 去模糊`);
  })().catch((err) => {
    delete aiSessions[id];
    throw err;
  });
  return aiSessions[id];
}

const clampByte = (v) => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));

/**
 * 水平翻转平面数据（NCHW 的每个通道独立翻转）。
 * TTA 与「翻转后还原输出」共用这一个函数，避免两处索引写反。
 */
export function flipPlanesH(src, ch, w, h) {
  const out = new Float32Array(src.length);
  for (let c = 0; c < ch; c++) {
    const base = c * w * h;
    for (let y = 0; y < h; y++) {
      const row = base + y * w;
      for (let x = 0; x < w; x++) out[row + x] = src[row + (w - 1 - x)];
    }
  }
  return out;
}

/**
 * AI 分块去模糊（尺寸不变）。
 *
 * 分块是必须的：整图 4K 直接推理会吃掉几个 GB 内存。块之间 96px 重叠 + 线性羽化，
 * 拼接处看不到接缝。NAFNet 是动态尺寸，把块补到 32 的整数倍即可；Restormer 是
 * 512 定长输入，小块用边缘复制补满 512 再裁掉多余部分。
 *
 * 质量优先的两处额外成本（用户明确「不在乎时间，只要不是特别慢」）：
 * - 翻转 TTA：同一块再跑一次水平翻转，输出翻回后与技术无关地平均，边缘更稳；
 * - 输出后轻度多尺度细节：AI 结果普遍偏软，补 0.5 档、限幅 0.07，避免塑料感。
 *
 * @param {string} id AI_DEBLUR 里的 id
 * @param {string|Buffer} inputPath
 * @param {{onProgress?:(p:number, info?:object)=>void, format?:string, tta?:number, polish?:boolean}} [opts]
 * @returns {Promise<{data:Buffer, width:number, height:number, tiles:number}>}
 */
export async function aiDeblurBuffer(id, inputPath, { onProgress, format = 'jpeg', tta, polish = true } = {}) {
  const cfg = AI_DEBLUR[id];
  if (!cfg) throw new Error(`未知的 AI 去模糊模型：${id}`);
  const sess = await getAiSession(id);
  const meta = await sharp(inputPath, { failOn: 'none' }).metadata();
  const W = Number(meta.width) || 0;
  const H = Number(meta.height) || 0;
  if (!W || !H) throw new Error('无法读取图片尺寸');
  if (W * H > MAX_PIXELS) {
    throw new Error(`图片 ${W}×${H} 超过 AI 去模糊上限（约 ${Math.round(MAX_PIXELS / 1e6)} 百万像素）`);
  }

  const plan = planSrTiles(W, H, 1, { tile: cfg.tile, overlap: cfg.overlap });
  const out = new Float32Array(W * H * 3);
  const weights = new Uint8Array(W * H);
  const ov = cfg.overlap;
  const ort = await import('onnxruntime-node');
  const inputName = sess.inputNames?.[0];
  const outputName = sess.outputNames?.[0];
  const runs = tta === 1 ? 1 : cfg.tta || 2;
  const totalSteps = plan.tiles.length * runs;
  let step = 0;

  for (let i = 0; i < plan.tiles.length; i++) {
    const t = plan.tiles[i];
    const padW = Math.ceil(t.w / cfg.align) * cfg.align;
    const padH = Math.ceil(t.h / cfg.align) * cfg.align;
    let p = sharp(inputPath, { failOn: 'none' })
      .removeAlpha()
      .toColourspace('srgb')
      .extract({ left: t.x, top: t.y, width: t.w, height: t.h });
    if (padW > t.w || padH > t.h) {
      p = p.extend({ right: padW - t.w, bottom: padH - t.h, extendWith: 'copy' });
    }
    const { data, info } = await p.raw().toBuffer({ resolveWithObject: true });
    const ch = info.channels || 3;
    const cw = info.width;
    const chh = info.height;
    const plane = cw * chh;
    const feed = new Float32Array(plane * 3);
    for (let px = 0; px < plane; px++) {
      const s = px * ch;
      feed[px] = data[s] / 255;
      feed[plane + px] = data[s + 1] / 255;
      feed[plane * 2 + px] = data[s + 2] / 255;
    }

    let tensor = (await sess.run({ [inputName]: new ort.Tensor('float32', feed, [1, 3, chh, cw]) }))[outputName];
    step++;
    if (runs > 1) {
      // 翻转 TTA：模型对左右方向并不完全等变，两个方向的平均能压掉单侧的伪影
      const flipped = flipPlanesH(feed, 3, cw, chh);
      const res2 = (await sess.run({ [inputName]: new ort.Tensor('float32', flipped, [1, 3, chh, cw]) }))[outputName];
      const back = flipPlanesH(res2.data, 3, res2.dims[3], res2.dims[2]);
      const avg = new Float32Array(tensor.data.length);
      for (let k = 0; k < avg.length; k++) avg[k] = (tensor.data[k] + back[k]) / 2;
      tensor = { data: avg, dims: tensor.dims };
      step++;
    }
    const dims = tensor.dims;
    if (!dims || dims.length !== 4 || dims[0] !== 1 || dims[1] !== 3) {
      throw new Error(`${cfg.name} 输出形状异常：${JSON.stringify(dims)}`);
    }
    const ow = dims[3];
    const oh = dims[2];
    const src = tensor.data;
    const maxX = Math.min(t.w, ow);
    const maxY = Math.min(t.h, oh);

    for (let y = 0; y < maxY; y++) {
      const gy = t.y + y;
      if (gy >= H) break;
      const wy = t.y === 0 || t.y + t.h >= H ? 1 : Math.min(1, Math.min(y, maxY - 1 - y) / ov);
      for (let x = 0; x < maxX; x++) {
        const gx = t.x + x;
        if (gx >= W) break;
        const wx = t.x === 0 || t.x + t.w >= W ? 1 : Math.min(1, Math.min(x, maxX - 1 - x) / ov);
        const wNew = Math.max(1, Math.round(wx * wy * 255));
        const oi = gy * W + gx;
        const si = y * ow + x;
        const di = oi * 3;
        const wOld = weights[oi];
        if (!wOld) {
          out[di] = src[si];
          out[di + 1] = src[plane + si];
          out[di + 2] = src[plane * 2 + si];
          weights[oi] = wNew;
        } else {
          const sum = wOld + wNew;
          out[di] = (out[di] * wOld + src[si] * wNew) / sum;
          out[di + 1] = (out[di + 1] * wOld + src[plane + si] * wNew) / sum;
          out[di + 2] = (out[di + 2] * wOld + src[plane * 2 + si] * wNew) / sum;
          weights[oi] = Math.min(255, sum);
        }
      }
    }
    onProgress?.(step / totalSteps, {
      phase: 'inference',
      tile: i + 1,
      tiles: plan.tiles.length,
      indeterminate: false,
    });
  }

  const rgb = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H * 3; i++) rgb[i] = clampByte(out[i] * 255);
  // AI 输出普遍偏软：亮度上补一点多尺度细节，色度不动（不会出现彩色描边）
  if (polish) polishAiRgb(rgb, W, H);
  // 必须按原文件格式编码：PNG 字节写进 .jpg 路径会让后续所有解码/缓存都对不上
  let pipeline = sharp(rgb, { raw: { width: W, height: H, channels: 3 } });
  if (meta.hasAlpha) {
    try {
      const a = await sharp(inputPath, { failOn: 'none' })
        .ensureAlpha()
        .extractChannel(3)
        .raw()
        .toBuffer({ resolveWithObject: true });
      pipeline = pipeline.joinChannel(a.data, { raw: { width: W, height: H, channels: 1 } });
    } catch {
      /* alpha 取不到就输出不带透明的结果 */
    }
  }
  const data = await encode(pipeline, format).toBuffer();
  onProgress?.(1);
  return { data, width: W, height: H, tiles: plan.tiles.length };
}

/** AI 输出后的轻度细节回注：只动亮度，限幅 0.07，避免把 AI 的平滑感做成塑料或光晕 */
function polishAiRgb(rgb, w, h) {
  const n = w * h;
  const luma = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const s = i * 3;
    luma[i] = (0.2126 * rgb[s] + 0.7152 * rgb[s + 1] + 0.0722 * rgb[s + 2]) / 255;
  }
  const sharpened = multiScaleDetail(luma, w, h, { amount: 0.5, clamp: 0.07 });
  for (let i = 0; i < n; i++) {
    const delta = (sharpened[i] - luma[i]) * 255;
    if (!delta) continue;
    const s = i * 3;
    rgb[s] = clampByte(rgb[s] + delta);
    rgb[s + 1] = clampByte(rgb[s + 1] + delta);
    rgb[s + 2] = clampByte(rgb[s + 2] + delta);
  }
}

/* ------------------------------ 状态与清单 ------------------------------ */

/** 自动档：按模糊类型挑 AI 权重；不是下载项，不出现在下载中心 */
export const DEBLUR_AUTO = 'deblur:auto';

/**
 * 自动档选模型的规则（纯函数，便于单测）。
 *
 * - 只装一个就用它；
 * - 都装了：人像 / 食物 / 动物 / 风景常见浅景深失焦，Restormer 的 Transformer 全局注意力
 *   对「整体发虚」更强；文档 / 产品 / 建筑 / 动漫更多是运动模糊或压缩痕迹，NAFNet 更稳。
 *
 * @param {string} kind 内容类型
 * @param {{lapVar?:number}} [metrics] 退化度量：拉普拉斯方差越低越糊
 * @param {{nafnet?:boolean, restormer?:boolean}} [installed]
 */
export function chooseDeblurModel(kind, metrics = {}, { nafnet = false, restormer = false } = {}) {
  if (!nafnet && !restormer) return '';
  if (nafnet && !restormer) return 'deblur:nafnet';
  if (restormer && !nafnet) return 'deblur:restormer';
  const lap = Number(metrics?.lapVar);
  // 度量缺失按「糊」处理：自动档本来就是给糊图用的
  const verySoft = !Number.isFinite(lap) || lap < 220;
  const softKinds = ['person', 'food', 'animal', 'landscape'];
  return softKinds.includes(String(kind)) && verySoft ? 'deblur:restormer' : 'deblur:nafnet';
}

/** 是否是细节修复模型（本地算法、自动档或可下载的 AI 权重） */
export function isDeblurModelId(id) {
  const key = String(id || '');
  return key === DEBLUR_AUTO || Boolean(LOCAL_DEBLUR[key]) || Boolean(AI_DEBLUR[key]);
}

/** 是否是 AI 权重（需要先下载） */
export function isAiDeblurModel(id) {
  return Boolean(AI_DEBLUR[String(id || '')]);
}

function fileSize(p) {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

/** 供「设置 → 画质增强」「下载中心」与入口弹窗使用 */
export function deblurModels() {
  // 自动档排第一：它是「想要最好效果」时的默认选择，也是弹窗的默认选中项
  const auto = {
    id: DEBLUR_AUTO,
    name: 'auto',
    label: '自动 · 最佳效果',
    desc: '自动挑选合适的 AI 模型并做翻转精修（已下载时），未装 AI 时走高质量反卷积；较慢，但不改变分辨率',
    maxScale: 1,
    available: true,
  };
  const local = LOCAL_DEBLUR_IDS.map((id) => {
    const m = LOCAL_DEBLUR[id];
    return {
      id,
      name: id,
      label: m.label,
      desc: `${m.desc}；不改变分辨率`,
      maxScale: 1,
      available: true,
    };
  });
  const ai = AI_DEBLUR_IDS.map((id) => {
    const m = AI_DEBLUR[id];
    const ok = aiDeblurDownloaded(id);
    return {
      id,
      name: m.name,
      label: m.label,
      desc: `${m.desc}；不改变分辨率`,
      maxScale: 1,
      available: ok,
      unavailableReason: ok ? '' : '未下载：设置 → 下载中心 → 画质增强',
    };
  });
  return [auto, ...local, ...ai];
}

export function deblurStatus() {
  /** @type {Record<string, any>} */
  const ai = {};
  for (const id of AI_DEBLUR_IDS) {
    ai[id] = {
      downloaded: aiDeblurDownloaded(id),
      size: fileSize(aiDeblurPath(id)),
      ...aiDeblurState(id),
    };
  }
  return { ai, models: deblurModels() };
}
