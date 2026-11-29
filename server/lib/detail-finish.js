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
 * @param {{sharpen?:number, clahe?:number, denoise?:string}} opts
 */
export function withDetailFinish(pipeline, { sharpen = 0, clahe = 0, denoise = '' } = {}) {
  let p = pipeline;
  const kernel = denoiseKernel(denoise);
  if (kernel) p = p.median(kernel);
  const cp = claheParams(clahe);
  if (cp) p = p.clahe(cp);
  const sp = sharpenParams(sharpen);
  if (sp) p = p.sharpen(sp);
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
