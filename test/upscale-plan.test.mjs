import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aiPassTiling,
  isHighQualityTarget,
  needsNative4x,
  planUpscaleStages,
  planUpscaleTiles,
} from '../server/lib/upscale-plan.js';

/**
 * 回归：ncnn 的 -t 分块与 -s≠4 组合会拼出错位方块（实测块边界列差是内部的 9.9 倍），
 * 而 4K/8K 的多轮放大每轮恰好是 2×。这里锁住「只有原生 4×（以及 CUGAN 的 2×）才分块」。
 */
test('分块只给原生 4× 用：2× 一律不分块', () => {
  const big = 4000 * 3000;
  assert.equal(aiPassTiling({ engine: 'realesrgan', scale: 4, pixels: big }), 256);
  assert.equal(aiPassTiling({ engine: 'realesrgan', scale: 2, pixels: big }), 0);
  assert.equal(aiPassTiling({ engine: 'realesrgan', scale: 3, pixels: big }), 0);
  // 小图不分块（分了纯属浪费）
  assert.equal(aiPassTiling({ engine: 'realesrgan', scale: 4, pixels: 800 * 600 }), 0);
});

test('CUGAN 只在原生 2× 时允许分块', () => {
  const big = 4000 * 3000;
  assert.equal(aiPassTiling({ engine: 'realcugan', scale: 2, pixels: big }), 256);
  assert.equal(aiPassTiling({ engine: 'realcugan', scale: 4, pixels: big }), 0);
});

/**
 * 回归：固定 4× 的模型被 `-s 2` 调用时，ncnn 会分块后逐块缩放，拼出整块错位的色块
 * （实测块边界列差是内部的 5 倍）。这条规则以前漏了，4K+ 增强写回过坏图。
 */
test('固定 4× 的模型不允许用 -s≠4，只能跑原生 4×', () => {
  assert.equal(needsNative4x({ engine: 'realesrgan', scalable: false, scale: 2 }), true);
  assert.equal(needsNative4x({ engine: 'realesrgan', scalable: false, scale: 3 }), true);
  assert.equal(needsNative4x({ engine: 'realesrgan', scalable: false, scale: 4 }), false);
  // 可变倍率模型（animevideov3）自带 2×/3× 权重，可以直传
  assert.equal(needsNative4x({ engine: 'realesrgan', scalable: true, scale: 2 }), false);
  // CUGAN 的 2× 是原生权重
  assert.equal(needsNative4x({ engine: 'realcugan', scale: 2 }), false);
});

test('4K / 8K 才算高画质，2K 不算', () => {
  assert.equal(isHighQualityTarget(2560, 1440), false);
  assert.equal(isHighQualityTarget(3840, 2160), true);
  assert.equal(isHighQualityTarget(7680, 4320), true);
});

test('已达标或无需放大时不产出阶段', () => {
  assert.deepEqual(planUpscaleStages({ curW: 1920, curH: 1080, targetW: 1920, targetH: 1080 }), []);
  assert.deepEqual(planUpscaleStages({ curW: 2560, curH: 1440, targetW: 1920, targetH: 1080 }), []);
});

test('2K → 4K 高画质拆成两轮，每轮不超过 2 倍', () => {
  const stages = planUpscaleStages({
    curW: 2560,
    curH: 1440,
    targetW: 3840,
    targetH: 2160,
    maxPerPass: 2,
    minRounds: 2,
  });
  assert.equal(stages.length, 2);
  for (const s of stages) assert.ok(s.scale <= 2.001, `单轮倍率 ${s.scale} 应 ≤ 2`);
  assert.equal(stages.at(-1).width, 3840);
  assert.equal(stages.at(-1).height, 2160);
});

test('1080p → 8K 多轮渐进，最终尺寸达标且单轮产物受内存保护限制', () => {
  const stages = planUpscaleStages({
    curW: 1920,
    curH: 1080,
    targetW: 7680,
    targetH: 4320,
    maxPerPass: 2,
    minRounds: 2,
    guardPixels: 180_000_000,
  });
  assert.ok(stages.length >= 2);
  assert.equal(stages.at(-1).width, 7680);
  assert.equal(stages.at(-1).height, 4320);
  for (const s of stages) assert.ok(s.width * s.height <= 180_000_000);
});

test('AI 整数倍率模式：8K 目标拆成两轮 2×，倍率都在 2~4 之间', () => {
  const stages = planUpscaleStages({
    curW: 1920,
    curH: 1080,
    targetW: 7680,
    targetH: 4320,
    maxPerPass: 4,
    minRounds: 2,
    integerScale: true,
  });
  assert.equal(stages.length, 2);
  for (const s of stages) {
    assert.ok(Number.isInteger(s.scale));
    assert.ok(s.scale >= 2 && s.scale <= 4);
  }
});

test('低画质目标只跑一轮', () => {
  const stages = planUpscaleStages({
    curW: 960,
    curH: 540,
    targetW: 1920,
    targetH: 1080,
    maxPerPass: 4,
    minRounds: 1,
    integerScale: true,
  });
  assert.equal(stages.length, 1);
  assert.equal(stages[0].scale, 2);
});

/**
 * 回归：整图 2× 就会超内存保护线的大图（6144×9558 → 2× 是 235MP）曾被整段跳过，
 * 链路退化成 lanczos 插值。分块规划必须「核心区严丝合缝铺满目标画布」，
 * 否则用户会看到错位、缺一列或重复一条的接缝。
 */
test('分块规划：核心区完整铺满目标画布，边界严格相邻', () => {
  const plan = planUpscaleTiles({ width: 3000, height: 2000, targetW: 4000, targetH: 2666, tile: 1280, pad: 32 });
  assert.ok(Math.abs(plan.scale - 4000 / 3000) < 1e-9);
  assert.equal(plan.outW, 4000);
  assert.equal(plan.outH, 2667);
  // 3 列 × 2 行
  assert.equal(plan.tiles.length, 6);

  const cols = plan.tiles.filter((t) => t.sy === 0);
  const rows = plan.tiles.filter((t) => t.sx === 0);
  assert.equal(cols.reduce((s, t) => s + t.cw, 0), plan.outW);
  assert.equal(rows.reduce((s, t) => s + t.ch, 0), plan.outH);
  // 同一行里，前一块右边界 = 后一块左边界（不重叠、不缺列）
  for (let i = 1; i < cols.length; i += 1) {
    const prevRight = cols[i - 1].dx + cols[i - 1].cx + cols[i - 1].cw;
    const nextLeft = cols[i].dx + cols[i].cx;
    assert.equal(prevRight, nextLeft);
  }
  // 块内核心区必须落在整块产物里
  for (const t of plan.tiles) {
    assert.ok(t.cx >= 0 && t.cy >= 0);
    assert.ok(t.cx + t.cw <= t.dw, `核心区超出块产物：${JSON.stringify(t)}`);
    assert.ok(t.cy + t.ch <= t.dh, `核心区超出块产物：${JSON.stringify(t)}`);
    assert.ok(t.dx + t.cx + t.cw <= plan.outW);
    assert.ok(t.dy + t.cy + t.ch <= plan.outH);
  }
});

test('分块规划：边缘块上下文被裁到图内，不出现负坐标', () => {
  const plan = planUpscaleTiles({ width: 3000, height: 2000, targetW: 4000, targetH: 2666, tile: 1280, pad: 32 });
  const first = plan.tiles[0];
  assert.equal(first.ex, 0);
  assert.equal(first.ey, 0);
  // 第二列开始带左上下文；最后一块右上下文裁到图内
  assert.equal(plan.tiles[1].ex, 1280 - 32);
  for (const t of plan.tiles) {
    assert.ok(t.ex >= 0 && t.ey >= 0);
    assert.ok(t.ex + t.ew <= 3000);
    assert.ok(t.ey + t.eh <= 2000);
  }
});

test('分块规划：小图也会整块覆盖，不因 tile 过大漏块', () => {
  const plan = planUpscaleTiles({ width: 800, height: 600, targetW: 1600, targetH: 1200 });
  assert.equal(plan.tiles.length, 1);
  assert.equal(plan.tiles[0].cw, 1600);
  assert.equal(plan.tiles[0].ch, 1200);
});
