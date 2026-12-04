// @ts-check
/**
 * 目标画质档位（纯数据 + 解析，便于单测与前端共用口径）。
 * 已移除 480P/720P：放大到这种尺寸对现有素材没有意义，只会把增强入口变得杂乱。
 * 从 2K 起每档都有「+」版本（留出一点余量，避免刚好差一两个像素被判未达标），
 * 上限 8K+（8192×4608）。
 */

export const ENHANCE_STANDARDS = {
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

/**
 * 把档位尺寸旋转到与图片同向。
 *
 * 档位统一按横屏 16:9 写（2K = 2560×1440）。直接套在竖图上会出事：
 * 「2K」会按宽 2560 放大成 2560×4552（11.6MP），既不是 2K 的体积，也和标签对不上；
 * 4K / 8K 只是把同一个错误放大。所以先转成同向的框（竖图 2K = 1440×2560），
 * 再按「填满目标框」等比放大，长边对长边、短边对短边。
 *
 * @param {{width:number,height:number}} target
 * @param {number} width 图片宽
 * @param {number} height 图片高
 */
export function orientTarget(target, width, height) {
  const tw = Math.max(0, Math.round(Number(target?.width) || 0));
  const th = Math.max(0, Math.round(Number(target?.height) || 0));
  if (!tw || !th) return { width: tw, height: th };
  const imagePortrait = Number(height) > Number(width);
  const targetPortrait = th > tw;
  return imagePortrait === targetPortrait ? { width: tw, height: th } : { width: th, height: tw };
}

/** 这张图对应的档位尺寸（已按图片方向旋转） */
export function getStandardTarget(standardKey, enhanceCfg, width, height) {
  return orientTarget(getStandardResolution(standardKey, enhanceCfg), width, height);
}

/** 距离档位还差多少倍；<= 1.001 视为已达标（与增强链路的早退阈值一致） */
export function standardScale(target, width, height) {
  return Math.max(
    Number(target?.width || 0) / Math.max(1, Number(width) || 0),
    Number(target?.height || 0) / Math.max(1, Number(height) || 0)
  );
}

/** 这张图是否已达到档位（档位已按方向匹配） */
export function meetsStandard(standardKey, enhanceCfg, width, height) {
  return standardScale(getStandardTarget(standardKey, enhanceCfg, width, height), width, height) <= 1.001;
}
