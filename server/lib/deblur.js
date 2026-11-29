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
 * - iterations 是 RL 迭代次数：6~9 足够，再多只是把噪点也迭代成细节；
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
  let iterations = lap >= 300 ? 5 : lap >= 200 ? 7 : 9;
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
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) {
        let xx = x + i;
        if (xx < 0) xx = 0;
        else if (xx >= w) xx = w - 1;
        acc += src[row + xx] * k[i + r];
      }
      tmp[row + x] = acc;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) {
        let yy = y + i;
        if (yy < 0) yy = 0;
        else if (yy >= h) yy = h - 1;
        acc += tmp[yy * w + x] * k[i + r];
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
 * @param {{sigma?:number, iterations?:number, strength?:number, kernel?:Float32Array, tmp?:Float32Array, tv?:number}} [opts]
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

/** 每张图允许的浮点运算预算（约 12 亿次乘加）：超了按比例砍迭代，避免 24MP 图卡几分钟 */
const RL_OP_BUDGET = 1_200_000_000;
/** 单张细节修复的像素上限：再大内存与耗时都不可接受（超分同样有内存保护线） */
const MAX_PIXELS = 16_000_000;

/**
 * 对一张图做本地锐化/去模糊（不改变分辨率）。
 *
 * @param {string|Buffer} input
 * @param {{width?:number, height?:number, format?:string, kind?:string, metrics?:Record<string, any>, algorithm?:string}} [opts]
 *   algorithm 取 LOCAL_DEBLUR 里的 id：rl（默认）/ rl-tv / guided / usm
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

  const metrics = opts.metrics || (await measureDegradation(input).catch(() => ({})));
  const plan = planDeblur({ kind: opts.kind || 'other', metrics });

  const kernel = gaussianKernel(plan.sigma);
  // 每个像素每次迭代要跑 4 遍一维卷积（前向 横+纵、反向 横+纵）
  const perIter = Math.max(1, w * h * kernel.length * 4);
  const iterations = Math.max(2, Math.min(plan.iterations, Math.floor(RL_OP_BUDGET / perIter)));
  plan.iterations = iterations;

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

  const fixed = runLocalAlgorithm(luma, cw, chh, opts.algorithm, plan, kernel, iterations);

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
    desc: 'Richardson–Lucy 反卷积，通用默认档；边缘变实，1–2 秒',
    algo: 'rl',
  },
  'deblur-tv': {
    id: 'deblur-tv',
    label: '去模糊 · TV 正则',
    desc: 'RL + 全变差正则，噪点 / 压缩痕迹重时更稳，不会把颗粒放大',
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
function runLocalAlgorithm(luma, w, h, modelId, plan, kernel, iterations) {
  const algo = LOCAL_DEBLUR[modelId]?.algo || 'rl';
  if (algo === 'usm') {
    plan.algorithm = algo;
    return unsharpDetail(luma, w, h, { sigma: 1.1, amount: 0.9 + plan.strength * 0.9, clamp: 0.22 });
  }
  if (algo === 'multiscale') {
    plan.algorithm = algo;
    return multiScaleDetail(luma, w, h, { amount: 0.9 + plan.strength * 0.9, clamp: 0.2 });
  }
  plan.algorithm = algo;
  return richardsonLucy(luma, w, h, {
    sigma: plan.sigma,
    iterations,
    strength: plan.strength,
    kernel,
    tv: algo === 'rl-tv' ? 0.12 : 0,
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
    overlap: 64,
    align: 32,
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
    overlap: 64,
    align: 512,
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
 * AI 分块去模糊（尺寸不变）。
 *
 * 分块是必须的：整图 4K 直接推理会吃掉几个 GB 内存。块之间 64px 重叠 + 线性羽化，
 * 拼接处看不到接缝。NAFNet 是动态尺寸，把块补到 32 的整数倍即可；Restormer 是
 * 512 定长输入，小块用边缘复制补满 512 再裁掉多余部分。
 *
 * @param {string} id AI_DEBLUR 里的 id
 * @param {string} inputPath
 * @param {{onProgress?:(p:number, info?:object)=>void, format?:string}} [opts]
 * @returns {Promise<{data:Buffer, width:number, height:number, tiles:number}>}
 */
export async function aiDeblurBuffer(id, inputPath, { onProgress, format = 'jpeg' } = {}) {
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

    const res = await sess.run({ [inputName]: new ort.Tensor('float32', feed, [1, 3, chh, cw]) });
    const tensor = res[outputName];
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
    onProgress?.((i + 1) / (plan.tiles.length + 1), {
      phase: 'inference',
      tile: i + 1,
      tiles: plan.tiles.length,
      indeterminate: false,
    });
  }

  const rgb = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H * 3; i++) rgb[i] = clampByte(out[i] * 255);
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

/* ------------------------------ 状态与清单 ------------------------------ */

/** 是否是细节修复模型（本地算法或可下载的 AI 权重） */
export function isDeblurModelId(id) {
  const key = String(id || '');
  return Boolean(LOCAL_DEBLUR[key]) || Boolean(AI_DEBLUR[key]);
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
  return [...local, ...ai];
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
