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

/** 4K 及以上算高画质：必须多轮，不能一轮拉到位 */
export function isHighQualityTarget(width, height) {
  const w = Math.max(0, Number(width) || 0);
  const h = Math.max(0, Number(height) || 0);
  return w >= 3840 || h >= 2160;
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
