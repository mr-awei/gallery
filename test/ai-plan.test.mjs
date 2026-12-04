import test from 'node:test';
import assert from 'node:assert/strict';
import { planAiPipeline, planFinalFit } from '../server/lib/ai-plan.js';
import { needsNative4x } from '../server/lib/upscale-plan.js';

/** 内置固定 4× 模型的能力描述 */
const FIXED_4X = { engine: 'realesrgan', scalable: false, maxScale: 4 };
const GUARD = 180_000_000;

/**
 * 契约：固定 4× 的模型（绝大多数 ESRGAN 权重）只能跑原生 4×。
 * 规划器可以给出 2×/3× 的「本轮目标」，但那种轮次必须被 needsNative4x 认出来，
 * 由 runOneStage 跑 4× 再缩回去 —— 绝不能把 -s≠4 直接交给 ncnn（会拼出错位方块）。
 */
test('固定 4× 模型：每轮倍率必须是 2~4 的整数，且非 4 时强制走原生 4×', () => {
  const plan = planAiPipeline({
    curW: 2004,
    curH: 1000,
    targetW: 3840,
    targetH: 2160,
    spec: FIXED_4X,
    guardPixels: GUARD,
  });
  assert.ok(plan.stages.length >= 1);
  for (const s of plan.stages) {
    assert.ok(Number.isInteger(s.scale), `倍率必须是整数，实际 ${s.scale}`);
    assert.ok(s.scale >= 2 && s.scale <= 4, `倍率必须在 2~4，实际 ${s.scale}`);
    assert.equal(
      needsNative4x({ engine: 'realesrgan', scalable: false, scale: s.scale }),
      s.scale !== 4,
      `scale=${s.scale} 的 native4x 判定与规划不一致`
    );
  }
});

/**
 * 契约：一轮 2× 就会超过内存保护线时，不能产出放大轮次，
 * 必须走分块（否则旧行为是整段跳过 AI、退回插值，用户看到「增强没区别」）。
 */
test('首轮就超内存保护线时必须走分块超分', () => {
  const plan = planAiPipeline({
    curW: 12000,
    curH: 8000,
    targetW: 16000,
    targetH: 10667,
    spec: FIXED_4X,
    guardPixels: GUARD,
  });
  assert.deepEqual(plan.stages, []);
  assert.equal(plan.tiled, true);
  assert.equal(plan.fallbackInterpolate, false);
});

test('带透明通道的图不走分块（拼接会丢 alpha）', () => {
  const plan = planAiPipeline({
    curW: 12000,
    curH: 8000,
    targetW: 16000,
    targetH: 10667,
    hasAlpha: true,
    spec: FIXED_4X,
    guardPixels: GUARD,
  });
  assert.equal(plan.tiled, false);
  assert.deepEqual(plan.stages, []);
  // 没有轮次也不能分块 → 只能退回插值，调用方据此提示画质有限
  assert.equal(plan.fallbackInterpolate, true);
});

test('剩余倍率超过 4× 时拆成多轮，每轮不超过 4×', () => {
  const plan = planAiPipeline({
    curW: 500,
    curH: 500,
    targetW: 8192,
    targetH: 8192,
    spec: FIXED_4X,
    guardPixels: GUARD,
  });
  assert.ok(plan.rest > 4);
  assert.ok(plan.stages.length >= 2, `应拆成多轮，实际 ${plan.stages.length} 轮`);
  for (const s of plan.stages) assert.ok(s.scale <= 4);
  // 一轮 4× 补不够的倍率不能交给分块（分块只跑一轮原生倍率）
  assert.equal(plan.tiled, false);
});

test('剩余倍率在 2~4× 之间走分块（所有图的统一路径）', () => {
  const plan = planAiPipeline({
    curW: 2004,
    curH: 1000,
    targetW: 4008,
    targetH: 2000,
    spec: FIXED_4X,
    guardPixels: GUARD,
  });
  assert.equal(plan.tiled, true);
  assert.equal(plan.rest, 2);
});

test('已达标返回 noop，不规划任何工作', () => {
  const plan = planAiPipeline({
    curW: 3840,
    curH: 2160,
    targetW: 3840,
    targetH: 2160,
    spec: FIXED_4X,
  });
  assert.equal(plan.noop, true);
  assert.deepEqual(plan.stages, []);
  assert.equal(plan.tiled, false);
  assert.equal(plan.preDenoise, false);
});

test('噪点图先降噪；降噪档位按计划值映射', () => {
  const base = {
    curW: 2004,
    curH: 1000,
    targetW: 4008,
    targetH: 2000,
    cuganAvailable: true,
    spec: FIXED_4X,
    guardPixels: GUARD,
  };
  const noisy = planAiPipeline({ ...base, bpp: 0.2 });
  assert.equal(noisy.preDenoise, true);
  assert.equal(noisy.denoiseLevel, 2);
  // 降噪已经压过噪点，后处理不要再做一次中值
  assert.equal(noisy.finishDenoise, '');

  assert.equal(planAiPipeline({ ...base, bpp: 1.2, denoiseHint: 'strong' }).denoiseLevel, 3);
  assert.equal(planAiPipeline({ ...base, bpp: 1.2, denoiseHint: 'mild' }).denoiseLevel, 1);
  // 干净图且没有降噪要求：不降噪，后处理也不需要额外去噪
  const clean = planAiPipeline({ ...base, bpp: 1.2 });
  assert.equal(clean.preDenoise, false);
  assert.equal(clean.finishDenoise, '');
});

test('大图跳过 CUGAN 降噪（2× 中间产物自己就超保护线）', () => {
  const plan = planAiPipeline({
    curW: 12000,
    curH: 8000,
    targetW: 16000,
    targetH: 10667,
    bpp: 0.1,
    cuganAvailable: true,
    spec: FIXED_4X,
    guardPixels: GUARD,
  });
  assert.equal(plan.preDenoise, false);
});

test('没装 CUGAN 时不规划降噪', () => {
  const plan = planAiPipeline({
    curW: 2004,
    curH: 1000,
    targetW: 4008,
    targetH: 2000,
    bpp: 0.1,
    cuganAvailable: false,
    spec: FIXED_4X,
  });
  assert.equal(plan.preDenoise, false);
});

test('纯函数：入参对象不会被修改，结果可重复', () => {
  const input = Object.freeze({
    curW: 1200,
    curH: 800,
    targetW: 3840,
    targetH: 2160,
    bpp: 0.2,
    cuganAvailable: true,
    denoiseHint: 'mild',
    spec: Object.freeze({ engine: 'realesrgan', scalable: false, maxScale: 4 }),
    guardPixels: GUARD,
  });
  const a = planAiPipeline(input);
  const b = planAiPipeline(input);
  assert.deepEqual(a, b);
  assert.equal(a.preDenoise, true);
  assert.equal(input.denoiseHint, 'mild');
  assert.equal(input.spec.maxScale, 4);
});

/**
 * 最终贴合的契约：尺寸按「刚好达到目标」，缩小补偿按真实缩小量。
 * 这三条覆盖了以前混在 IO 里的三元表达式（顺序写错会表现为「放大了但不够锐」）。
 */
test('贴合：按目标等比贴合，最后一维刚好达到标准', () => {
  const fit = planFinalFit({ stageW: 4008, stageH: 2000, targetW: 3840, targetH: 2160 });
  // 宽已经超过目标，高度还不够 → 以高度为准，宽等比例超出
  assert.equal(fit.f, 2160 / 2000);
  assert.equal(fit.finalH, 2160);
  assert.ok(fit.finalW >= 3840);
  // 没有缩小（f > 1）时不做补偿
  assert.equal(fit.shrink, 1);
});

test('贴合：模型原生产物被缩小时按 modelOutW/finalW 补偿锐化', () => {
  // 固定 4× 模型：2× 那轮实际出 4× 再缩一半
  const fit = planFinalFit({
    stageW: 4000,
    stageH: 2000,
    targetW: 4000,
    targetH: 2000,
    modelOutW: 8000,
  });
  assert.equal(fit.f, 1);
  assert.equal(fit.finalW, 4000);
  assert.equal(fit.shrink, 2);
});

test('贴合：分块产物直接采用分块层给出的缩小比', () => {
  const fit = planFinalFit({
    stageW: 8000,
    stageH: 4000,
    targetW: 4000,
    targetH: 2000,
    modelOutW: 9999,
    tiled: true,
    tiledShrink: 3,
  });
  assert.equal(fit.shrink, 3);
  // 分块已经缩到目标，贴合比例是 0.5（调用方据此决定还要不要再 resize）
  assert.equal(fit.f, 0.5);
  assert.equal(fit.finalW, 4000);
});

test('贴合：异常输入不产生 0 或 NaN 尺寸', () => {
  const fit = planFinalFit({ stageW: 0, stageH: 0, targetW: 0, targetH: 0 });
  assert.ok(fit.finalW >= 1 && fit.finalH >= 1);
  assert.ok(Number.isFinite(fit.shrink) && fit.shrink > 0);
});
