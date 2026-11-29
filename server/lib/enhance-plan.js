// @ts-check
/**
 * 画质增强的决策层（纯函数）：按「画面内容 + 退化程度 + 本机已装模型」选出
 * 最合适的超分模型与后处理参数。
 *
 * 以前的增强只有一个「模型下拉框」，默认就是插值放大——分辨率到了、细节没有，
 * 用户的实际感受就是「画质一点没改善」。这里把三件事分开决策：
 *   1. 用哪个超分引擎（人物/风景/产品/二次元各自的最优模型不同）；
 *   2. 要不要先降噪（噪点重的图直接超分等于把噪点也放大）；
 *   3. 最后补多少细节（锐化强度、局部对比、是否抑制光晕）。
 *
 * 决策表按开源社区实测结论排的优先级：
 * - 人物：NMKD-Siax / HFA2k 皮肤过渡自然，Real-ESRGAN x4plus 容易「塑料脸」；
 * - 风景：Nomos8kSC 高频保留好，Swin2SR realworld 塑料感更少但要吃 CPU；
 * - 产品：LSDIRplusC 边缘锐利、文字与 logo 不糊；干净素材用 Swin2SR classical 最稳；
 * - 二次元：realesrgan-x4plus-anime 是这类内容的公认基线；
 * - 文档/截图：不能上强锐化，否则文字边缘全是白边。
 */
import { degradationProfile } from './degrade.js';

/** 内容类型 → 模型优先级（前面的没装就往后取） */
export const KIND_MODEL_PREFERENCE = {
  person: [
    // 人像优先照片向模型：Siax/HFA2k 是二次元向，放大亚洲人像容易磨皮成插画感
    'esrgan:4xLSDIR',
    'esrgan:4xNomos8kSC',
    'esrgan:4xHFA2k',
    'esrgan:4x_NMKD-Siax_200k',
    'ai-realesrgan-x4plus',
    'onnx:swin2SR-realworld-sr-x4-64-bsrgan-psnr',
  ],
  landscape: [
    'esrgan:4xNomos8kSC',
    'onnx:swin2SR-realworld-sr-x4-64-bsrgan-psnr',
    'esrgan:4xLSDIR',
    'esrgan:RealESRGAN_General_x4_v3',
    'esrgan:4x_NMKD-Superscale-SP_178000_G',
    'ai-realesrgan-x4plus',
  ],
  product: [
    'esrgan:4xLSDIRplusC',
    'esrgan:4xLSDIRCompactC3',
    'ai-realesrgan-x4plus',
    'onnx:swin2SR-classical-sr-x2-64',
    'esrgan:4x_NMKD-Superscale-SP_178000_G',
  ],
  food: [
    'esrgan:4xLSDIRplusC',
    'esrgan:4xLSDIR',
    'esrgan:4x_NMKD-Siax_200k',
    'ai-realesrgan-x4plus',
  ],
  animal: [
    'esrgan:4xLSDIR',
    'esrgan:4xNomos8kSC',
    'esrgan:4x_NMKD-Siax_200k',
    'esrgan:4xHFA2k',
    'ai-realesrgan-x4plus',
  ],
  architecture: [
    'esrgan:4xNomos8kSC',
    'esrgan:4xLSDIRplusC',
    'esrgan:4xLSDIR',
    'ai-realesrgan-x4plus',
  ],
  anime: ['ai-realesrgan-x4plus-anime', 'esrgan:4xHFA2k', 'esrgan:4xLSDIRCompactC3', 'ai-realesr-animevideov3'],
  document: [
    'onnx:swin2SR-classical-sr-x2-64',
    'esrgan:4xLSDIRCompactC3',
    'ai-realesr-animevideov3',
    'ai-realesrgan-x4plus',
    'onnx:swin2SR-lightweight-x2-64',
  ],
  other: [
    // 认不出内容时用通用照片模型。Siax / General v3 都是被替代的老档，
    // 只当最后兜底；它们拿到第一顺位会把人像放大成插画
    'esrgan:4xLSDIR',
    'esrgan:4xNomos8kSC',
    'ai-realesrgan-x4plus',
    'onnx:swin2SR-realworld-sr-x4-64-bsrgan-psnr',
    'esrgan:RealESRGAN_General_x4_v3',
  ],
};

/** 噪声重的图（先降噪再超分）用哪一档 CUGAN 降噪 */
export const DENOISE_LEVEL = { mild: 1, normal: 2, strong: 3 };

/**
 * 本机已装的超分资源：
 * @typedef {object} InstalledModels
 * @property {boolean} [aiRuntime] Real-ESRGAN 运行库是否可用
 * @property {boolean} [cugan] Real-CUGAN 是否可用
 * @property {string[]} [community] 已安装的社区模型 id（esrgan:xxx）
 * @property {string[]} [onnx] 已下载的 Swin2SR 模型 id
 * @property {boolean} [builtinAnime] 运行库是否带 anime 模型
 */

/**
 * 在候选列表里挑第一个可用的。
 * @param {string[]} list
 * @param {InstalledModels} installed
 */
export function firstAvailable(list, installed = {}) {
  const community = new Set(installed.community || []);
  const onnx = new Set(installed.onnx || []);
  for (const id of list) {
    if (id.startsWith('esrgan:')) {
      if (installed.aiRuntime && community.has(id)) return id;
    } else if (id.startsWith('onnx:')) {
      if (onnx.has(id)) return id;
    } else if (id.startsWith('cugan:')) {
      if (installed.cugan) return id;
    } else if (installed.aiRuntime) {
      return id; // 内置模型（ai-realesrgan-*）只要运行库在就能用
    }
  }
  return '';
}

/**
 * 选定超分模型。
 * @param {{kind?:string, installed?:InstalledModels}} opts
 * @returns {{model:string, reason:string}}
 */
export function chooseEnhanceModel({ kind = 'other', installed = {} } = {}) {
  const pref = KIND_MODEL_PREFERENCE[kind] || KIND_MODEL_PREFERENCE.other;
  const hit = firstAvailable(pref, installed);
  if (hit) return { model: hit, reason: `按「${kind}」内容优先选择 ${hit}` };
  // 一个 AI 模型都没装：退回内置插值里最锐的一档，并让调用方把它标成「非 AI」
  return { model: 'sharp-detail', reason: '未安装任何 AI 超分模型，退回插值 + 细节强化' };
}

/**
 * 后处理（补细节）参数。
 *
 * 关键取舍（参数是在真实低清人像上肉眼比对出来的，不是拍脑袋）：
 * - 默认**不开局部对比（CLAHE）**：实测在 480px 压缩图上开 maxSlope=2，
 *   皮肤与头发立刻出「油画感 + 白色斑块」——这正是用户说的「越增强越糟」。
 *   CLAHE 只留给「又糊又平」的低对比扫描件，且只给最弱一档；
 * - 锐化强度整体收敛到 0.3~0.7（USM sigma≈0.7、m2≈1.2）：能把插值放大的糊边
 *   收紧成清晰边缘，又不会在压缩块上打出白边；
 * - 噪点重：先中值去噪，锐化砍到 45% —— 否则锐化把噪点当细节放大；
 * - 极度模糊：锐化略加，此时画面里几乎没有可放大的噪点；
 * - 文档/截图：锐化压到最低，避免文字边缘白边与彩色描边；
 * - 平坦区占比高（大片天空/纯色背景）：不加局部对比，否则出脏斑。
 *
 * @param {{kind?:string, metrics?:object}} opts
 */
export function planFinish({ kind = 'other', metrics = {} } = {}) {
  const d = degradationProfile(metrics);
  const base = {
    person: 0.5,
    landscape: 0.6,
    product: 0.7,
    food: 0.6,
    animal: 0.6,
    architecture: 0.7,
    anime: 0.45,
    document: 0.28,
    other: 0.55,
  }[kind] ?? 0.55;

  let sharpen = base;
  if (d.veryBlurry) sharpen += 0.2;
  else if (d.blurry) sharpen += 0.1;
  if (d.veryNoisy) sharpen *= 0.45;
  else if (d.noisy) sharpen *= 0.7;
  if (kind === 'document') sharpen = Math.min(sharpen, 0.32);
  sharpen = Math.max(0, Math.min(1.2, Number(sharpen.toFixed(2))));

  // 局部对比（CLAHE）默认关闭。
  // 实测结论：在 480px 压缩人像上开 maxSlope=2 → 皮肤「油画感」；
  // 在白底产品图上开 1 → 背景出现大片脏斑（平坦区被放大成块）。
  // 这两个恰恰是最常见的两类素材，所以自动档一律不做局部对比，
  // 补细节只靠亮度通道 USM。需要更强局部对比的场景应做成显式选项，
  // 而不是替用户默认打开。
  const clahe = 0;

  // 先去噪的分档：只对真正噪点重的图做，干净图多这一步只会损失细节
  const denoise = d.veryNoisy ? 'strong' : d.noisy ? 'normal' : '';

  return {
    sharpen,
    clahe,
    denoise,
    /** 需要补细节的强度（0~1），供 UI 展示与日志 */
    detail: d.needDetail,
    profile: d,
  };
}

/**
 * 完整方案：模型 + 后处理 + 是否两级（先降噪再超分）。
 * @param {{kind?:string, confidence?:number, metrics?:object, installed?:InstalledModels}} opts
 */
export function planEnhance({ kind = 'other', confidence = 0, metrics = {}, installed = {} } = {}) {
  const chosen = chooseEnhanceModel({ kind, installed });
  const finish = planFinish({ kind, metrics });
  const twoStage = Boolean(finish.denoise) && Boolean(installed.cugan) && Boolean(installed.aiRuntime);
  return {
    kind,
    confidence,
    model: chosen.model,
    reason: chosen.reason,
    twoStage,
    denoise: finish.denoise,
    finish: { sharpen: finish.sharpen, clahe: finish.clahe },
    detail: finish.detail,
    metrics,
  };
}

/** 给界面/日志用的一句话说明 */
export function describePlan(plan = {}) {
  const parts = [];
  if (plan.kind) parts.push(`内容：${plan.kind}`);
  if (plan.model) parts.push(`模型：${plan.model}`);
  if (plan.twoStage) parts.push('先降噪再超分');
  if (plan.finish?.sharpen) parts.push(`补细节 ${plan.finish.sharpen}`);
  return parts.join(' · ');
}
