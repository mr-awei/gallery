// @ts-check
/**
 * 多轮渐进放大规划（纯函数，便于单测）。
 *
 * 一次性把 1080p 拉到 8K（4 倍）会让插值 / 超分模型在单轮里“猜”太多像素，
 * 细节发糊、边缘出现涂抹和伪影。高画质目标改成多轮小倍率渐进放大：
 * 每一轮只放大 1.4~2 倍，最后再精确贴合到目标尺寸，失真明显更小。
 */

/** 单轮产物超过这个像素量才考虑分块（小图分块纯属浪费） */
export const TILE_MIN_PIXELS = 1_500_000;

/**
 * 单轮该不该给 ncnn 传 `-t`（分块大小）。
 *
 * 实机实测（realesrgan-ncnn-vulkan + x4plus，1600×2400 输入）：
 * - `-s 4 -t 256` 与不分块的输出几乎一致（平均差 0.9/765）；
 * - `-s 2 -t 256` 与不分块的输出平均差 57/765，块边界列差是内部列差的 9.9 倍
 *   （不分块时只有 0.24），即每块内容被错位拼接 —— 用户看到的「4K 以上整张图变成错位方块」。
 *
 * 原因是分块只对「模型原生 4×」成立：`-s 2/3` 要先按倍率预缩放每块，块与块之间的
 * 采样原点不同，拼回去就是错位的。而多轮渐进放大的 4K/8K 目标恰好每轮都是 2×，
 * 于是必然踩中。
 *
 * 结论：只有 realesrgan 的 4× 大图才分块；其余一律不分块（工具内部本来就是 4× 网络，
 * 内存不会因为不分块而翻倍），失败时再由调用方退回「4× + 分块 + 缩放」。
 *
 * @param {{engine?:string, scale?:number, pixels?:number}} opts
 * @returns {number} 0 表示不分块
 */
export function aiPassTiling({ engine = 'realesrgan', scale = 4, pixels = 0 } = {}) {
  if (pixels <= TILE_MIN_PIXELS) return 0;
  // realesrgan 只有原生 4× 的分块是可靠的
  if (engine === 'realesrgan') return scale === 4 ? 256 : 0;
  // CUGAN 的原生 2× 分块实测干净（与不分块平均差 0.01/765），可放心用
  if (engine === 'realcugan') return scale === 2 ? 256 : 0;
  return 0;
}

/**
 * 固定 4× 的 realesrgan 模型能不能直接交给 ncnn 的 `-s` 处理。
 *
 * 不能：`-s≠4` 时 ncnn 会先按倍率预缩放再分块，块间采样原点不同，拼回去就是错位色块
 * （实测 `-s2` 的块边界列差是内部列的 5 倍）。所以这类模型一律只跑原生 4×，
 * 倍率交给 sharp 在整图上缩放。只有自带 2×/3× 权重的可变倍率模型（animevideov3）例外。
 *
 * @param {{engine?:string, scalable?:boolean, scale?:number}} opts
 */
export function needsNative4x({ engine = 'realesrgan', scalable = false, scale = 4 } = {}) {
  return engine === 'realesrgan' && !scalable && scale !== 4;
}

/** 4K 及以上算高画质：必须多轮，不能一轮拉到位 */
export function isHighQualityTarget(width, height) {
  const w = Math.max(0, Number(width) || 0);
  const h = Math.max(0, Number(height) || 0);
  return w >= 3840 || h >= 2160;
}

/**
 * 大图分块超分规划（纯函数）。
 *
 * 为什么需要它：整图跑一轮 2× 就会超过内存保护线时（例如 6144×9558 的 2× 是 235MP），
 * `planUpscaleStages` 会直接返回空数组，调用方于是把 AI 整段跳过、退化成 lanczos 插值 ——
 * 用户看到的就是「4K 以上增强肉眼没区别」。这里把源图切成带上下文的块逐块跑模型，
 * 再按「核心区」拼回目标尺寸的画布。
 *
 * 拼接不留缝的关键：每块的目标矩形按**核心区**（不含上下文 padding）计算，
 * 相邻块的边界都取 round(x*scale)，所以 A 的右边界与 B 的左边界是同一个整数，
 * 既不重叠也不空一列。
 *
 * @param {object} opts
 * @param {number} opts.width 源宽
 * @param {number} opts.height 源高
 * @param {number} opts.targetW 目标宽（含放大后的最终宽）
 * @param {number} opts.targetH 目标高
 * @param {number} [opts.tile] 每块的核心边长（源像素）
 * @param {number} [opts.pad] 每块四周多取的上下文（源像素），避免块边界被模型切出硬边
 * @returns {{scale:number, outW:number, outH:number, tiles:object[]}}
 */
export function planUpscaleTiles({ width, height, targetW, targetH, tile = 1280, pad = 32 }) {
  const w = Math.max(1, Math.round(Number(width) || 1));
  const h = Math.max(1, Math.round(Number(height) || 1));
  const tw = Math.max(1, Math.round(Number(targetW) || 1));
  const th = Math.max(1, Math.round(Number(targetH) || 1));
  const scale = Math.max(tw / w, th / h);
  const outW = Math.max(1, Math.round(w * scale));
  const outH = Math.max(1, Math.round(h * scale));
  const t = Math.max(64, Math.round(Number(tile) || 1280));
  const p = Math.max(0, Math.round(Number(pad) || 0));

  const tiles = [];
  for (let sy = 0; sy < h; sy += t) {
    const sh = Math.min(t, h - sy);
    for (let sx = 0; sx < w; sx += t) {
      const sw = Math.min(t, w - sx);
      // 取块：核心 + 四周上下文（边缘块自动裁到图内，不能出现负坐标）
      const ex = Math.max(0, sx - p);
      const ey = Math.max(0, sy - p);
      const ew = Math.min(w, sx + sw + p) - ex;
      const eh = Math.min(h, sy + sh + p) - ey;
      // 目标矩形：整块（含上下文）映射到输出画布上的位置与尺寸
      const dx = Math.round(ex * scale);
      const dy = Math.round(ey * scale);
      const dw = Math.max(1, Math.round((ex + ew) * scale) - dx);
      const dh = Math.max(1, Math.round((ey + eh) * scale) - dy);
      // 核心区在「整块产物」里的偏移与尺寸（拼回画布时只取这一块）
      const cx = Math.round(sx * scale) - dx;
      const cy = Math.round(sy * scale) - dy;
      const cw = Math.max(1, Math.round((sx + sw) * scale) - Math.round(sx * scale));
      const ch = Math.max(1, Math.round((sy + sh) * scale) - Math.round(sy * scale));
      tiles.push({ sx, sy, sw, sh, ex, ey, ew, eh, dx, dy, dw, dh, cx, cy, cw, ch });
    }
  }
  return { scale, outW, outH, tiles };
}

/**
 * @param {object} opts
 * @param {number} opts.curW
 * @param {number} opts.curH
 * @param {number} opts.targetW
 * @param {number} opts.targetH
 * @param {number} [opts.maxPerPass] 单轮最大倍率（AI 4×、插值 2×）
 * @param {number} [opts.maxRounds]
 * @param {number} [opts.minRounds] 高画质至少跑几轮
 * @param {boolean} [opts.integerScale] AI 引擎只接受整数倍率
 * @param {number} [opts.guardPixels] 单轮产物像素上限（内存保护）
 * @returns {{width:number,height:number,scale:number}[]} 每一轮的目标尺寸
 */
export function planUpscaleStages({
  curW,
  curH,
  targetW,
  targetH,
  maxPerPass = 2,
  maxRounds = 8,
  minRounds = 1,
  integerScale = false,
  guardPixels = Number.POSITIVE_INFINITY,
}) {
  const w = Math.max(1, Math.round(Number(curW) || 1));
  const h = Math.max(1, Math.round(Number(curH) || 1));
  const tw = Math.max(1, Math.round(Number(targetW) || 1));
  const th = Math.max(1, Math.round(Number(targetH) || 1));
  const needed = Math.max(tw / w, th / h);
  if (needed <= 1.02) return [];

  // 把总倍率平均拆到 n 轮，每轮倍率尽量小；整数倍率（AI）向上取整后产物可能略超目标，
  // 最后由 sharp 精确贴合，误差只会是几个百分点。
  const idealRounds = Math.ceil(Math.log(needed) / Math.log(Math.max(1.01, maxPerPass)));
  const rounds = Math.min(maxRounds, Math.max(minRounds, idealRounds));
  const factor = Math.pow(needed, 1 / rounds);
  const scale = integerScale
    ? Math.max(2, Math.min(maxPerPass, Math.ceil(factor)))
    : Math.min(maxPerPass, factor);

  const stages = [];
  let cw = w;
  let ch = h;
  for (let i = 0; i < rounds; i += 1) {
    const nextW = Math.round(cw * scale);
    const nextH = Math.round(ch * scale);
    if (nextW * nextH > guardPixels) break; // 内存保护：剩下的一点点交给最后的精确贴合
    stages.push({ width: nextW, height: nextH, scale });
    cw = nextW;
    ch = nextH;
    if (Math.max(tw / cw, th / ch) <= 1.02) break;
  }
  return stages;
}
