// @ts-check
/**
 * 画质退化度量：模糊 / 噪点 / 压缩块 / 平坦区占比。
 *
 * 为什么需要它：同样一张 800px 的图，有的是「本来就没细节」（只能靠 AI 重建），
 * 有的是「细节还在只是被 JPEG 压糊了」（先降噪 + 去块 + 适度锐化就够）。
 * 不区分这两种情况，一律「拉分辨率 + 锐化」，结果就是把噪点也一起放大 ——
 * 用户看到的正是「分辨率上去了，画质一点没改善」。
 *
 * 全部度量都在缩小后的灰度图上做（单张几毫秒），只用于决策，不参与最终像素。
 * 纯函数（laplacianVariance / noiseSigma / blockiness）单独导出，便于单测。
 */
import sharp from 'sharp';

/** 决策用工作边长：再大对结论没有帮助，只是更慢 */
const WORK = 320;
/** 压缩块检测用 1:1 中心裁切的最大边长（缩放会把 8×8 网格破坏掉，必须原像素） */
const BLOCK_CROP = 768;

/**
 * 拉普拉斯响应统计：方差越大越清晰（与 quality.js 同一套核，便于口径一致）。
 * @param {Uint8Array|Buffer} gray 单通道灰度
 */
export function laplacianVariance(gray, width, height) {
  const w = Math.max(3, width | 0);
  const h = Math.max(3, height | 0);
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  let edges = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const lap = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
      sum += lap;
      sumSq += lap * lap;
      if (Math.abs(lap) > 24) edges++;
      count++;
    }
  }
  if (!count) return { variance: 0, meanAbs: 0, edgeRatio: 0 };
  const mean = sum / count;
  return {
    variance: Math.max(0, sumSq / count - mean * mean),
    meanAbs: 0,
    edgeRatio: edges / count,
  };
}

/**
 * 噪点标准差估计（Immerkær 快速估计）：拉普拉斯绝对值均值 × 常数。
 * 该估计在边缘强的图上会偏高，所以先用边缘占比做一次剔除（见 measureDegradation）。
 * @param {Uint8Array|Buffer} gray
 */
export function noiseSigma(gray, width, height) {
  const w = Math.max(3, width | 0);
  const h = Math.max(3, height | 0);
  let sum = 0;
  let count = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const lap = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
      // 强边缘（>64）几乎一定来自真实结构，不计入噪声
      if (Math.abs(lap) <= 64) {
        sum += Math.abs(lap);
        count++;
      }
    }
  }
  if (!count) return 0;
  // sqrt(pi/2) / 6 ≈ 0.2087
  return (sum / count) * 0.2087;
}

/**
 * JPEG 8×8 压缩块强度：块边界处的水平/垂直梯度均值 ÷ 块内部梯度均值。
 * 1.0 = 没有块效应；> 1.25 说明压缩痕迹明显（网络图、多次转存的图）。
 */
export function blockiness(gray, width, height, block = 8) {
  const w = Math.max(block * 4, width | 0);
  const h = Math.max(block * 4, height | 0);
  let edgeSum = 0;
  let edgeN = 0;
  let innerSum = 0;
  let innerN = 0;
  for (let y = 1; y < h - 1; y++) {
    const onRow = (y % block === 0);
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const dx = Math.abs(gray[i + 1] - gray[i]);
      const dy = Math.abs(gray[i + w] - gray[i]);
      if (onRow || x % block === 0) {
        edgeSum += dx + dy;
        edgeN += 2;
      } else {
        innerSum += dx + dy;
        innerN += 2;
      }
    }
  }
  if (!innerN || !edgeN) return 1;
  const edge = edgeSum / edgeN;
  const inner = innerSum / innerN || 1e-6;
  return edge / inner;
}

/** 平坦区占比：|梯度| 很小的像素比例。平坦区多说明画面要么干净要么糊，锐化要更保守 */
export function flatRatio(gray, width, height, thresh = 3) {
  const w = Math.max(2, width | 0);
  const h = Math.max(2, height | 0);
  let flat = 0;
  let count = 0;
  for (let y = 0; y < h - 1; y += 2) {
    for (let x = 0; x < w - 1; x += 2) {
      const i = y * w + x;
      const g = Math.abs(gray[i + 1] - gray[i]) + Math.abs(gray[i + w] - gray[i]);
      if (g <= thresh) flat++;
      count++;
    }
  }
  return count ? flat / count : 0;
}

/** 按文件的「每像素字节数」粗判压缩强度（不需要解码，快） */
export function bytesPerPixel(sizeBytes, width, height) {
  const px = Math.max(1, (Number(width) || 0) * (Number(height) || 0));
  return (Number(sizeBytes) || 0) / px;
}

/**
 * 度量一张图的退化程度。入参可以是路径或 Buffer。
 * @param {string|Buffer} input
 * @returns {Promise<{width:number,height:number,lapVar:number,noise:number,block:number,flat:number,edgeRatio:number}>}
 */
export async function measureDegradation(input) {
  const { data, info } = await sharp(input, { failOn: 'none' })
    .rotate()
    .greyscale()
    .resize(WORK, WORK, { fit: 'inside', withoutEnlargement: true })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const lap = laplacianVariance(data, info.width, info.height);
  const noise = noiseSigma(data, info.width, info.height);
  const flat = flatRatio(data, info.width, info.height);

  // 块效应必须在原像素上量：缩放过一次，8×8 网格就没了
  /** @type {any} */
  const meta = await sharp(input, { failOn: 'none' }).metadata().catch(() => ({}));
  const srcW = Number(meta.width) || 0;
  const srcH = Number(meta.height) || 0;
  let block = 1;
  if (srcW >= 64 && srcH >= 64) {
    try {
      const side = Math.min(BLOCK_CROP, srcW, srcH);
      const left = Math.max(0, Math.round((srcW - side) / 2));
      const top = Math.max(0, Math.round((srcH - side) / 2));
      // 只做 1:1 裁切、不缩放：nearest 也只是为了显式保证没有重采样
      const crop = await sharp(input, { failOn: 'none' })
        .rotate()
        .greyscale()
        .extract({ left, top, width: side, height: side })
        .raw()
        .toBuffer({ resolveWithObject: true });
      block = blockiness(crop.data, crop.info.width, crop.info.height);
    } catch {
      /* 读不了就按「无块效应」处理，不影响主流程 */
    }
  }

  return {
    width: Number(meta.width) || 0,
    height: Number(meta.height) || 0,
    lapVar: Math.round(lap.variance),
    noise: Number(noise.toFixed(2)),
    block: Number(block.toFixed(3)),
    flat: Number(flat.toFixed(3)),
    edgeRatio: Number(lap.edgeRatio.toFixed(3)),
  };
}

/**
 * 退化画像：把度量翻译成「该做什么」。
 * 阈值取自常见图库实测：手机原图 lapVar 普遍 300+、噪点 < 4；
 * 微信/网页转存图 lapVar 100~250、噪点 6~12、块效应 1.3+。
 */
export function degradationProfile(m = {}) {
  const lapVar = Number(m.lapVar) || 0;
  const noise = Number(m.noise) || 0;
  const block = Number(m.block) || 1;
  const flat = Number(m.flat) || 0;
  const blurry = lapVar < 160;
  const veryBlurry = lapVar < 60;
  // 只认像素实测证据（块边界梯度 / 噪点估计）。
  // 曾经按「每像素字节数 bpp」判压缩，实测误报严重：1920×1920 的高质量 JPEG
  // bpp 只有 0.12（画面越平滑 bpp 越低），会被误判成「重度压缩」而加一道降噪 ——
  // 降噪抹细节，正好和「要补细节」的目标反着来。bpp 仍记录在度量里，只作参考。
  const noisy = noise >= 7;
  const veryNoisy = noise >= 12;
  const compromised = block >= 1.22;
  return {
    blurry,
    veryBlurry,
    noisy,
    veryNoisy,
    compressed: compromised,
    /** 细节重建（AI 超分）之外还需要多少「补细节」：0~1 */
    needDetail: Math.max(
      0,
      Math.min(1, (veryBlurry ? 0.55 : blurry ? 0.35 : 0.12) + (flat > 0.75 ? 0.1 : 0) + (compromised ? 0.15 : 0))
    ),
  };
}
