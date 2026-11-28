// @ts-check
/**
 * 目标画质档位（纯数据 + 解析，便于单测与前端共用口径）。
 * 已移除 480P/720P：放大到这种尺寸对现有素材没有意义，只会把增强入口变得杂乱。
 * 从 2K 起每档都有「+」版本（留出一点余量，避免刚好差一两个像素被判未达标），
 * 上限 8K+（8192×4608）。
 */

export const ENHANCE_STANDARDS = {
  '1080p': { width: 1920, height: 1080, label: '1080P（1920×1080）' },
  '2k': { width: 2560, height: 1440, label: '2K（2560×1440）' },
  '2k+': { width: 2880, height: 1620, label: '2K+（2880×1620）' },
  '3k': { width: 3072, height: 1728, label: '3K（3072×1728）' },
  '3k+': { width: 3200, height: 1800, label: '3K+（3200×1800）' },
  '4k': { width: 3840, height: 2160, label: '4K（3840×2160）' },
  '4k+': { width: 4096, height: 2304, label: '4K+（4096×2304）' },
  '5k': { width: 5120, height: 2880, label: '5K（5120×2880）' },
  '5k+': { width: 5760, height: 3240, label: '5K+（5760×3240）' },
  '6k': { width: 6144, height: 3456, label: '6K（6144×3456）' },
  '6k+': { width: 6400, height: 3600, label: '6K+（6400×3600）' },
  '7k': { width: 7168, height: 4032, label: '7K（7168×4032）' },
  '7k+': { width: 7500, height: 4224, label: '7K+（7500×4224）' },
  '8k': { width: 7680, height: 4320, label: '8K（7680×4320）' },
  '8k+': { width: 8192, height: 4608, label: '8K+（8192×4608）' },
  custom: { width: 0, height: 0, label: '自定义' },
};

/**
 * @param {string} standardKey
 * @param {{customWidth?:number,customHeight?:number}} [enhanceCfg]
 */
export function getStandardResolution(standardKey, enhanceCfg = {}) {
  const key = Object.prototype.hasOwnProperty.call(ENHANCE_STANDARDS, standardKey) ? standardKey : '2k';
  if (key === 'custom') {
    // 自定义最高也只到 8K+：超过按比例收回来（不改宽高比）
    const rawW = Math.max(64, Math.round(Number(enhanceCfg.customWidth) || 1920));
    const rawH = Math.max(64, Math.round(Number(enhanceCfg.customHeight) || 1080));
    const cap = Math.min(8192 / rawW, 4608 / rawH, 1);
    return { width: Math.round(rawW * cap), height: Math.round(rawH * cap) };
  }
  return { width: ENHANCE_STANDARDS[key].width, height: ENHANCE_STANDARDS[key].height };
}
