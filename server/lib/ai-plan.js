// @ts-check
/**
 * AI 增强链路的参数决策（纯函数）。
 *
 * 以前「要不要先降噪」「分块还是多轮」「补多少细节」这些判断和 IO、临时文件、
 * 进度回调混在 enhanceImageAi 里，每个判断都引用不同的中间变量（stageW/stageH/rest/
 * denoiseTooBig…）。改一处就要把整条链路在脑子里重跑一遍，也没法单独测 ——
 * 这就是参数组合爆炸的根源。
 *
 * 现在所有决策收在这里，输入只有「图片事实 + 模型能力 + 目标」，
 * enhanceImageAi 退化成「按计划执行 IO」。这里不做任何文件、进程、数据库操作。
 */
import { planUpscaleStages } from './upscale-plan.js';

/** 单张处理的内存保护上限（与 enhance.js 同源，测试里可以显式传入更小的值） */
export const AI_GUARD_PIXELS = 180_000_000;

/** 单张图最多连跑几轮 AI 超分（2×2×2×2 = 16 倍）；再多只是拿算力换噪点 */
export const AI_MAX_ROUNDS = 5;

/** 噪点判据：每像素字节数低于这个值视为压缩噪点重（高质量 JPEG 通常 0.5~1.5 B/像素） */
export const NOISY_BPP = 0.3;

/** 规划要求的降噪强度 → Real-CUGAN 的 denoise 档位；'' 表示没指定 */
export function denoiseLevelOf(hint = '') {
  if (hint === 'strong') return 3;
  if (hint === 'mild') return 1;
  return 2;
}

/**
 * 计划 AI 放大链路。
 *
 * 顺序上有一个不变量：先降噪（CUGAN 2×）再算放大轮数 —— 降噪已经把图变成 2×，
 * 轮数必须按降噪后的尺寸算，否则会多放大一轮、最后再缩回去，等于白算一次还更糊。
 *
 * @param {object} opts
 * @param {number} opts.curW 源宽
 * @param {number} opts.curH 源高
 * @param {number} opts.targetW 目标宽
 * @param {number} opts.targetH 目标高
 * @param {boolean} [opts.hasAlpha] 带透明通道（分块拼接会丢 alpha）
 * @param {number} [opts.bpp] 每像素字节数（无像素实测时的降级判据）
 * @param {number} [opts.noise] 像素实测噪点估计（Immerkær）
 * @param {number} [opts.block] 像素实测 JPEG 块效应强度
 * @param {number} [opts.flat] 平坦区占比
 * @param {string} [opts.denoiseHint] 计划要求的降噪档位（'' / mild / strong）
 * @param {boolean} [opts.cuganAvailable] 本机是否装了 Real-CUGAN
 * @param {{engine?:string, scalable?:boolean, maxScale?:number}} [opts.spec] 主模型能力
 * @param {number} [opts.guardPixels] 单轮产物像素上限
 * @param {number} [opts.maxRounds] 最多几轮
 * @returns {{
 *   needed:number, outW:number, outH:number, noop:boolean,
 *   preDenoise:boolean, denoiseLevel:number,
 *   stages:{width:number,height:number,scale:number}[],
 *   tiled:boolean, rest:number, fallbackInterpolate:boolean,
 *   finishDenoise:string, notes:string[]
 * }}
 */
export function planAiPipeline({
  curW,
  curH,
  targetW,
  targetH,
  hasAlpha = false,
  bpp = 1,
  noise,
  block,
  flat,
  denoiseHint = '',
  cuganAvailable = false,
  spec = {},
  guardPixels = AI_GUARD_PIXELS,
  maxRounds = AI_MAX_ROUNDS,
}) {
  const w = Math.max(1, Math.round(Number(curW) || 1));
  const h = Math.max(1, Math.round(Number(curH) || 1));
  const tw = Math.max(1, Math.round(Number(targetW) || 1));
  const th = Math.max(1, Math.round(Number(targetH) || 1));
  const guard = Math.max(1, Number(guardPixels) || AI_GUARD_PIXELS);

  const needed = Math.max(tw / w, th / h);
  const outW = Math.max(1, Math.round(w * needed));
  const outH = Math.max(1, Math.round(h * needed));

  /** 已达标：调用方要返回 noop，不能假装增强了 */
  const noop = needed <= 1.001;

  // 先降噪：CUGAN 可用 + (计划要求降噪 或 像素实测噪点/压缩块严重)。
  // 有实测噪声时不再用 bpp 猜：平滑大图 bpp 天然低，会被误判成噪点图白跑一轮降噪。
  const hasNoise = noise !== undefined && noise !== null && Number.isFinite(Number(noise));
  const hasBlock = block !== undefined && block !== null && Number.isFinite(Number(block));
  const n = hasNoise ? Number(noise) : 0;
  const compressed = hasBlock ? Number(block) >= 1.25 : false;
  const measuredNoisy = hasNoise ? n >= 7 || compressed : Number(bpp) < NOISY_BPP;
  const denoiseTooBig = w * h * 4 > guard;
  const effectiveHint =
    denoiseHint ||
    (hasNoise ? (n >= 12 ? 'strong' : n >= 7 || compressed ? 'normal' : '') : '');
  const preDenoise = !denoiseTooBig && cuganAvailable && (Boolean(denoiseHint) || measuredNoisy);

  // 降噪产物是 2×，后续轮数必须按降噪后的尺寸规划
  const stageW = preDenoise ? w * 2 : w;
  const stageH = preDenoise ? h * 2 : h;

  const maxPerPass = spec.scalable ? 4 : Math.min(Number(spec.maxScale) || 4, 4);
  const stages = planUpscaleStages({
    curW: stageW,
    curH: stageH,
    targetW: tw,
    targetH: th,
    maxPerPass,
    maxRounds,
    minRounds: 1,
    integerScale: true,
    guardPixels: guard,
  });

  // 分块超分是所有图的统一路径（每块按模型原生倍率算，再由 sharp 缩到目标画布）：
  // 小图 1~2 块，开销与整图跑一次相同；大图内存峰值恒定，不会被内存保护线整段跳过。
  // 两个例外：带透明通道（分块会丢 alpha）；剩余倍率 >4（一轮原生 4× 补不够，交给多轮规划）。
  const rest = Math.max(tw / stageW, th / stageH);
  const tiled = !hasAlpha && rest > 1.02 && (rest <= 4.05 || !stages.length);

  const notes = [];
  if (preDenoise) notes.push(`先降噪：CUGAN 2×（档位 ${denoiseLevelOf(effectiveHint)}）`);
  if (tiled) notes.push(`分块超分：剩余 ${rest.toFixed(2)}×`);
  else if (!stages.length) notes.push('没有可执行的放大轮次，整图退回插值');
  if (hasAlpha && rest > 1.02) notes.push('带透明通道，不走分块（避免丢 alpha）');
  if (denoiseTooBig && cuganAvailable) notes.push('图像过大，跳过 CUGAN 降噪');

  return {
    needed,
    outW,
    outH,
    noop,
    preDenoise,
    denoiseLevel: denoiseLevelOf(effectiveHint),
    stages,
    tiled,
    rest,
    fallbackInterpolate: !tiled && stages.length === 0 && !noop,
    // 降噪已经压过噪点，后处理不要再做一次中值（会连带把细节抹平）
    finishDenoise: preDenoise ? '' : effectiveHint,
    notes,
  };
}

/**
 * 最终贴合：超分产物 → 目标画布，并算出「模型原生产物 → 最终图」的真实缩小比。
 *
 * 为什么单独抽出来：固定 4× 的模型内部会先出 4× 再缩到本轮规划尺寸，
 * 这半次缩小会抹平细节，后处理必须按**真实**缩小量补锐化。
 * 以前这条三元表达式混在 IO 里，三种来源（分块 / 模型原生产物 / 贴合）互相遮盖，
 * 改错一个分支只会表现为「放大了但不够锐」，没有任何测试能抓住。
 *
 * @param {object} opts
 * @param {number} opts.stageW 贴合前宽
 * @param {number} opts.stageH 贴合前高
 * @param {number} opts.targetW 目标宽
 * @param {number} opts.targetH 目标高
 * @param {number} [opts.modelOutW] 模型最后一次的原生产物宽度
 * @param {boolean} [opts.tiled] 是否分块产物（倍率由分块层给出）
 * @param {number} [opts.tiledShrink] 分块层的缩小比（modelScale / scale）
 * @returns {{f:number, finalW:number, finalH:number, shrink:number}}
 */
export function planFinalFit({
  stageW,
  stageH,
  targetW,
  targetH,
  modelOutW = 0,
  tiled = false,
  tiledShrink = 1,
}) {
  const w = Math.max(1, Math.round(Number(stageW) || 1));
  const h = Math.max(1, Math.round(Number(stageH) || 1));
  const tw = Math.max(1, Number(targetW) || 1);
  const th = Math.max(1, Number(targetH) || 1);
  const f = Math.max(tw / w, th / h);
  const finalW = Math.max(1, Math.round(w * f));
  const finalH = Math.max(1, Math.round(h * f));
  const shrink = tiled
    ? Math.max(0.01, Number(tiledShrink) || 1)
    : modelOutW > finalW
      ? modelOutW / finalW
      : f < 1
        ? 1 / f
        : 1;
  return { f, finalW, finalH, shrink };
}
