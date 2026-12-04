// @ts-check
/**
 * 「补细节」后处理：超分只负责把像素变多，细节与锐度必须单独补，否则就是
 * 「分辨率上去了、画质没变」。
 *
 * 三层处理，全部作用在亮度通道上（libvips 的 clahe / sharpen 默认就在 LAB 的 L 上）：
 *   1. 去噪（可选）：噪点重的图先做一次中值，避免下面两步把噪点当细节放大；
 *   2. 局部对比（CLAHE）：把被压缩/低光压平的纹理拉回来，属于「补细节」的主力；
 *   3. 非锐化掩膜（USM）：sigma/m1/m2 控制半径与强度，边缘更利落。
 *
 * 为什么不做 RGB 直接锐化：三通道各自锐化会在高对比边缘产生彩色描边（色偏），
 * 且噪声在三通道独立放大后无法靠亮度阈值抑制。
 */
import sharp from 'sharp';

/**
 * 各编码格式的单边像素上限（只列真的会撞墙的）：
 * - WebP / libwebp：单边最多 16383px，16384 起 sharp 直接报
 *   「Processed image is too large for the WebP format」；
 * - JPEG：65535px，实际碰不到，不设防。
 * 增强前用 formatFitError 预检：否则要等 AI 超分全部跑完、最后编码时才失败。
 */
export const FORMAT_MAX_SIDE = { webp: 16383 };

/** 目标尺寸超出编码格式上限时返回可读的错误文案；放得下返回空串 */
export function formatFitError(format, w, h) {
  const f = String(format || '').toLowerCase();
  const max = FORMAT_MAX_SIDE[f];
  if (!max || (w <= max && h <= max)) return '';
  return (
    `目标 ${w}×${h} 超出 ${f.toUpperCase()} 单边 ${max}px 上限：` +
    `原图是 ${f.toUpperCase()}，竖图按目标宽度放大会把长边推到 ${Math.max(w, h)}px，文件无法保存。` +
    `可以改选更低的画质目标，或确认转成 JPEG 后继续增强（会替换原文件、扩展名变为 .jpg）`
  );
}

/**
 * 决定写回时的输出格式：
 * - 原格式装得下 → 保持原格式；
 * - 装不下且用户未确认 → 抛带 code=format_convert_needed 的错误（前端据此弹确认框）；
 * - 装不下但已确认 → 改存 JPEG（单边 65535px，8K 竖图也放得下）。
 */
export function resolveOutputFormat(format, w, h, allowConvert) {
  if (!formatFitError(format, w, h)) return format;
  if (!allowConvert) {
    /** @type {Error & {code?: string}} */
    const err = new Error(formatFitError(format, w, h));
    err.code = 'format_convert_needed';
    throw err;
  }
  const jpegErr = formatFitError('jpeg', w, h);
  if (jpegErr) throw new Error(jpegErr);
  return 'jpeg';
}

/** 强度 → USM 参数（纯函数，便于单测与调参） */
export function sharpenParams(strength = 1) {
  const s = Math.max(0, Math.min(2, Number(strength) || 0));
  if (s <= 0.001) return null;
  return {
    // 半径随强度缓慢增长：sigma 太大就是「发光」，太小只作用于单像素噪点
    sigma: Number((0.5 + s * 0.35).toFixed(3)),
    // m1 控制平坦区增益（低），m2 控制边缘增益（高）
    m1: Number(Math.min(1.4, 0.5 + s * 0.5).toFixed(3)),
    m2: Number(Math.min(2.4, 0.6 + s * 1.1).toFixed(3)),
  };
}

/**
 * 两段锐化：细部 + 结构。
 *
 * 为什么必须两段：超分模型把像素变多之后，画面里有两层「软」——
 *   - 细部软（模型把高频抹平、插值把边缘摊开）：小半径高增益能收紧；
 *   - 结构软（大块明暗过渡被拉平）：小半径锐化完全够不到，只能靠中大半径。
 * 实测（2004×1000 真实照片 → AI 2× → 缩到 4K → 缩到 1000px 显示尺寸）：
 *   单段 σ0.675：拉普拉斯方差 +46%，梯度 −10%（看起来更「平」）；
 *   两段 σ0.8/σ2.8：方差 +126%，梯度 +5%，才是肉眼可见的更锐。
 *
 * 两段都把 m1 压得很低：平坦区（天空、皮肤）不加增益，只在边缘抬对比，
 * 避免把噪点当细节放大（这正是以前「越增强越脏」的来源）。
 *
 * @param {number} strength 0~2，来自内容类型 + 退化程度的计划值
 * @param {{shrink?:number}} [opts] shrink>1 表示结果被缩小过，按比例补偿锐度
 * @returns {{sigma:number,m1:number,m2:number}[]}
 */
export function sharpenPasses(strength = 1, { shrink = 1 } = {}) {
  const s = Math.max(0, Math.min(2, Number(strength) || 0));
  if (s <= 0.001) return [];
  // 被缩小过的图更软：缩小越多补偿越强（最多 +35%，再多就是白边）
  const boost = 1 + Math.min(0.35, Math.max(0, (Number(shrink) || 1) - 1) * 0.5);
  const k = Math.min(2, s * boost);
  return [
    // 细部：只给边缘增益（m1=0.3 保证平坦区几乎不动）
    { sigma: Number((0.6 + 0.28 * k).toFixed(2)), m1: 0.3, m2: Number((1.2 + 0.8 * k).toFixed(2)) },
    // 结构：中大半径，把插值 / 缩小抹平的中频对比拉回来
    { sigma: Number((1.8 + 0.7 * k).toFixed(2)), m1: 0.1, m2: Number((0.5 + 0.55 * k).toFixed(2)) },
  ];
}

/** 局部对比强度（CLAHE）→ 参数；0 表示关闭。
 *  注意 sharp 的 maxSlope 只收 0~100 的整数（libvips 默认 3.0），
 *  所以内部设计值（0~4 的连续刻度）在出口处取整，不能直接把小数传下去。 */
export function claheParams(maxSlope = 0) {
  const slope = Math.max(0, Math.min(4, Number(maxSlope) || 0));
  if (slope <= 0.05) return null;
  return {
    // tile 越小越「局部」，但也越容易在平坦区留下块状痕迹
    width: 12,
    height: 12,
    maxSlope: Math.max(1, Math.min(100, Math.round(slope))),
  };
}

/** 去噪档位 → 中值核大小；0 表示不去噪 */
export function denoiseKernel(level = '') {
  if (level === 'strong') return 5;
  if (level === 'normal' || level === 'mild') return 3;
  return 0;
}

/**
 * 把补细节步骤串到已有的 sharp 管线上（不额外编解码，只增加处理阶段）。
 * @param {import('sharp').Sharp} pipeline
 * @param {{sharpen?:number, clahe?:number, denoise?:string, shrink?:number}} opts
 */
export function withDetailFinish(pipeline, { sharpen = 0, clahe = 0, denoise = '', shrink = 1 } = {}) {
  let p = pipeline;
  const kernel = denoiseKernel(denoise);
  if (kernel) p = p.median(kernel);
  const cp = claheParams(clahe);
  if (cp) p = p.clahe(cp);
  for (const sp of sharpenPasses(sharpen, { shrink })) p = p.sharpen(sp);
  return p;
}

/**
 * 独立入口：对已解码的图片做补细节，返回指定格式的 Buffer。
 * 用于「线上服务返回的图」「外部替换过的文件」这类没有现成管线的场景。
 *
 * @param {string|Buffer} input
 * @param {{sharpen?:number, clahe?:number, denoise?:string, format?:string}} opts
 */
export async function applyDetailFinish(input, { sharpen = 0, clahe = 0, denoise = '', format = 'jpeg' } = {}) {
  const pipeline = withDetailFinish(sharp(input, { failOn: 'none' }), { sharpen, clahe, denoise });
  return encode(pipeline, format).toBuffer({ resolveWithObject: true });
}

/** 统一编码：与 enhance.js 写回时保持同一套质量参数 */
export function encode(pipeline, format = 'jpeg') {
  if (format === 'png') return pipeline.png();
  if (format === 'webp') return pipeline.webp({ quality: 92 });
  if (format === 'avif') return pipeline.avif({ quality: 60 });
  return pipeline.jpeg({ quality: 94, mozjpeg: true, chromaSubsampling: '4:4:4' });
}
