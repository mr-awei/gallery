import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gaussianKernel, richardsonLucy, planDeblur } from '../server/lib/deblur.js';
import { MODEL_CATALOG, catalogItem } from '../server/lib/model-catalog.js';

/**
 * 锐化 / 去模糊（细节修复）的回归测试。
 *
 * 守两件事：
 * 1. 反卷积真的在「让边缘更陡」，而不是把像素整体乘一个系数（那种假锐化在纯色区域也会变）；
 * 2. 参数决策与内容类型/噪点的关系不能反过来（噪点重还加大锐化 = 噪点放大器）。
 */

test('gaussianKernel：归一化、对称、半径随 sigma 增长且不超过上限', () => {
  for (const sigma of [0.3, 1, 1.6, 3, 10]) {
    const k = gaussianKernel(sigma);
    assert.equal(k.length % 2, 1, '核长度必须是奇数');
    let sum = 0;
    for (let i = 0; i < k.length; i++) sum += k[i];
    assert.ok(Math.abs(sum - 1) < 1e-6, `sigma=${sigma} 的核未归一化：${sum}`);
    for (let i = 0; i < k.length; i++) {
      assert.ok(Math.abs(k[i] - k[k.length - 1 - i]) < 1e-7, `sigma=${sigma} 的核不对称`);
    }
  }
  assert.ok(gaussianKernel(2).length > gaussianKernel(0.8).length);
  // 半径上限 8 → 最长 17 抽头（再大就不是「去模糊」而是「重绘」了）
  assert.ok(gaussianKernel(99).length <= 17);
});

/**
 * 构造「硬阶跃 + 已知高斯 PSF」的测试图：
 * 边缘的能量总和（全变差）与宽度无关，所以判定要用**最大梯度**（边缘峰值陡度），
 * 用梯度均值会得出「怎么锐化都不变」的错误结论。
 */
function blurredStep(w = 96, h = 64, sigma = 2) {
  const step = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) step[y * w + x] = x < w / 2 ? 0 : 1;
  const k = gaussianKernel(sigma);
  const r = (k.length - 1) >> 1;
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) {
        const xx = Math.max(0, Math.min(w - 1, x + i));
        acc += step[y * w + xx] * k[i + r];
      }
      tmp[y * w + x] = acc;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) {
        const yy = Math.max(0, Math.min(h - 1, y + i));
        acc += tmp[yy * w + x] * k[i + r];
      }
      out[y * w + x] = acc;
    }
  }
  return out;
}

/** 中间若干行的最大水平梯度：越大说明边缘越陡 */
function peakSlope(y, w, h) {
  let max = 0;
  for (let row = h / 2 - 4; row < h / 2 + 4; row++) {
    for (let x = 1; x < w; x++) {
      max = Math.max(max, Math.abs(y[row * w + x] - y[row * w + x - 1]));
    }
  }
  return max;
}

test('richardsonLucy：边缘变陡、结果仍在 0~1、平坦区不被凭空造出结构', () => {
  const w = 96;
  const h = 64;
  const before = blurredStep(w, h, 2);
  const after = richardsonLucy(before, w, h, { sigma: 2, iterations: 10, strength: 1 });

  assert.equal(after.length, before.length);
  const slopeBefore = peakSlope(before, w, h);
  const slopeAfter = peakSlope(after, w, h);
  assert.ok(slopeAfter > slopeBefore * 1.3, `边缘没有变陡：${slopeBefore} → ${slopeAfter}`);

  for (let i = 0; i < after.length; i++) {
    assert.ok(after[i] >= 0 && after[i] <= 1, `第 ${i} 个像素越界：${after[i]}`);
  }
  // 远离边缘的平坦区不应出现大幅波动
  const corner = after[5 * w + 5];
  assert.ok(Math.abs(corner - before[5 * w + 5]) < 0.06, '平坦区被造出了结构');
});

test('richardsonLucy：strength=0 等于原图（回注比例是唯一的效果开关）', () => {
  const w = 32;
  const h = 32;
  const src = blurredStep(w, h, 3);
  const out = richardsonLucy(src, w, h, { sigma: 1.2, iterations: 4, strength: 0 });
  for (let i = 0; i < src.length; i++) assert.ok(Math.abs(out[i] - src[i]) < 1e-6);
});

test('planDeblur：越糊 PSF 估得越大、迭代越多；噪点重则收敛', () => {
  const veryBlurry = planDeblur({ metrics: { lapVar: 40, noise: 1, flat: 0.3 } });
  const blurred = planDeblur({ metrics: { lapVar: 130, noise: 1, flat: 0.3 } });
  const sharp = planDeblur({ metrics: { lapVar: 420, noise: 1, flat: 0.3 } });
  assert.ok(veryBlurry.sigma > blurred.sigma, '更糊的图应估更大的 PSF');
  assert.ok(blurred.sigma > sharp.sigma);
  assert.ok(veryBlurry.iterations >= blurred.iterations);
  assert.ok(blurred.iterations > sharp.iterations);
  assert.ok(blurred.strength > sharp.strength, '清晰的图不应该全量反卷积');

  const clean = planDeblur({ metrics: { lapVar: 200, noise: 1, flat: 0.3 } });
  const noisy = planDeblur({ metrics: { lapVar: 200, noise: 14, flat: 0.3 } });
  assert.ok(noisy.strength < clean.strength, '噪点重时必须降低回注');
  assert.ok(noisy.iterations <= clean.iterations, '噪点重时不应增加迭代');
});

test('planDeblur：文档类收敛锐化（文字振铃比糊更刺眼）', () => {
  const doc = planDeblur({ kind: 'document', metrics: { lapVar: 120, noise: 1, flat: 0.2 } });
  const photo = planDeblur({ kind: 'landscape', metrics: { lapVar: 120, noise: 1, flat: 0.2 } });
  assert.ok(doc.strength < photo.strength);
  assert.ok(doc.sigma <= photo.sigma);
  assert.ok(doc.strength <= 0.65);
});

test('下载中心清单：NAFNet 去模糊条目可被解析，且标注为不改变分辨率', () => {
  const item = catalogItem('deblur:nafnet');
  assert.ok(item, '清单里缺少 deblur:nafnet');
  assert.equal(item.group, 'upscale');
  assert.ok(item.sizeHint > 80_000_000, '体积提示明显偏小（ONNX 约 91.7MB）');
  assert.equal(item.license, 'MIT');
  assert.ok(/不改变分辨率/.test(item.note || ''), '说明里应写清它与超分的区别');
  // id 不能和已有条目撞车
  assert.equal(MODEL_CATALOG.filter((m) => m.id === 'deblur:nafnet').length, 1);
});
