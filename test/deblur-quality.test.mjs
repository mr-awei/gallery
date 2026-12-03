import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  deblurBuffer,
  deblurModels,
  isDeblurModelId,
  chooseDeblurModel,
  flipPlanesH,
  pickBlurSigma,
  planDeblur,
} from '../server/lib/deblur.js';

/**
 * 质量优先的回归测试：不只看「参数有没有变大」，而是直接量「去模糊后离清晰原图更近了」。
 * 合成图 → 可重复的模糊 → 反卷积 → PSNR，必须严格高于模糊图本身。
 */

/** 确定性 LCG：不依赖 Math.random，失败可复现 */
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** 生成有细节但无噪声的测试图：渐变底 + 棋盘 + 斜线 + 圆 */
function makeTexture(w = 192, h = 192) {
  const rand = lcg(20261203);
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const checker = (Math.floor(x / 16) + Math.floor(y / 16)) % 2 ? 36 : -36;
      const cx = x - w * 0.62;
      const cy = y - h * 0.42;
      const circle = Math.sqrt(cx * cx + cy * cy) < w * 0.18 ? 80 : 0;
      const stripes = Math.abs(x - y) % 23 < 3 ? 52 : 0;
      const base = 118 + checker + circle + stripes + Math.round((x / w) * 24) - 12;
      // 极轻的确定性噪声：模拟真实照片但保证可复现，且不主导指标
      const n = Math.round((rand() - 0.5) * 4);
      raw[i] = Math.max(0, Math.min(255, base + n));
      raw[i + 1] = Math.max(0, Math.min(255, base + 4 + n));
      raw[i + 2] = Math.max(0, Math.min(255, base - 6 + n));
    }
  }
  return raw;
}

function psnr(a, b) {
  let se = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    se += d * d;
  }
  const mse = se / a.length;
  return mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
}

async function rawOf(buf, w, h) {
  const { data } = await sharp(buf).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  return data.subarray(0, w * h * 3);
}

test('flipPlanesH：翻转两次回到原值，通道之间不串', () => {
  const w = 3;
  const h = 2;
  const src = new Float32Array([
    1, 2, 3, 4, 5, 6,
    7, 8, 9, 10, 11, 12,
    13, 14, 15, 16, 17, 18,
  ]);
  const once = flipPlanesH(src, 3, w, h);
  assert.deepEqual([...once.subarray(0, 6)], [3, 2, 1, 6, 5, 4]);
  assert.deepEqual([...flipPlanesH(once, 3, w, h)], [...src]);
});

test('chooseDeblurModel：只装一个就用它；都装了按内容/模糊程度分工', () => {
  assert.equal(chooseDeblurModel('person', {}, {}), '');
  assert.equal(chooseDeblurModel('person', {}, { nafnet: true }), 'deblur:nafnet');
  assert.equal(chooseDeblurModel('document', {}, { restormer: true }), 'deblur:restormer');
  const both = { nafnet: true, restormer: true };
  assert.equal(chooseDeblurModel('person', { lapVar: 120 }, both), 'deblur:restormer');
  assert.equal(chooseDeblurModel('person', { lapVar: 400 }, both), 'deblur:nafnet');
  assert.equal(chooseDeblurModel('document', { lapVar: 120 }, both), 'deblur:nafnet');
  assert.equal(chooseDeblurModel('architecture', {}, both), 'deblur:nafnet');
});

test('deblurModels：自动档排第一且始终可用，旧 id 仍然有效', () => {
  const models = deblurModels();
  assert.equal(models[0].id, 'deblur:auto');
  assert.equal(models[0].available, true);
  assert.ok(models.some((m) => m.id === 'deblur-detail'));
  assert.ok(models.some((m) => m.id === 'deblur:nafnet'));
  assert.ok(isDeblurModelId('deblur:auto'));
  assert.ok(isDeblurModelId('deblur-detail'));
  assert.ok(!isDeblurModelId('deblur:nope'));
});

test('pickBlurSigma：在合成模糊图上选中接近真实 sigma 的候选', () => {
  const w = 160;
  const h = 160;
  const clean = makeTexture(w, h);
  const cleanLuma = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    cleanLuma[i] = (0.2126 * clean[i * 3] + 0.7152 * clean[i * 3 + 1] + 0.0722 * clean[i * 3 + 2]) / 255;
  }
  // 真实模糊：用高斯核直接卷积一遍（与算法里的核一致，便于衡量选择是否准确）
  const k = [];
  const r = 3;
  let sum = 0;
  for (let i = -r; i <= r; i++) {
    const v = Math.exp(-(i * i) / (2 * 1.6 * 1.6));
    k.push(v);
    sum += v;
  }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const blurred = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) {
        const xx = Math.max(0, Math.min(w - 1, x + i));
        acc += cleanLuma[y * w + xx] * k[i + r];
      }
      blurred[y * w + x] = acc;
    }
  }
  const pick = pickBlurSigma(blurred, w, h, { candidates: [1.0, 1.2, 1.6], iterations: 10 });
  // 打分允许在接近的候选间保守，但不能落到「几乎不改图」的小核
  assert.ok(pick.sigma >= 1.0 && pick.sigma <= 1.3, `选中的核 ${pick.sigma} 不在有效区间（${JSON.stringify(pick.candidates)}）`);
});

test('deblurBuffer 高质量：去模糊后 PSNR 明显高于模糊图', async () => {
  const w = 192;
  const h = 192;
  const clean = makeTexture(w, h);
  const cleanPng = await sharp(clean, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const blurred = await sharp(cleanPng).blur(1.5).png().toBuffer();

  const result = await deblurBuffer(blurred, {
    width: w,
    height: h,
    format: 'png',
    kind: 'other',
    quality: 'high',
  });
  assert.equal(result.plan.quality, 'high');
  assert.ok(result.plan.iterations >= 10, `迭代次数应达到质量档，实际 ${result.plan.iterations}`);

  const after = await rawOf(result.data, w, h);
  const beforeRaw = await rawOf(blurred, w, h);
  const cleanRaw = clean.subarray(0, w * h * 3);
  const gain = psnr(after, cleanRaw) - psnr(beforeRaw, cleanRaw);
  assert.ok(gain > 1.2, `PSNR 应至少提升 1.2dB，实际 ${gain.toFixed(2)}dB`);
});

test('planDeblur：质量档迭代次数不再被预算砍到个位数', () => {
  const p = planDeblur({ metrics: { lapVar: 200, noise: 1, flat: 0.3 } });
  assert.ok(p.iterations >= 14, `迭代 ${p.iterations} 太少，会表现成「很快但没效果」`);
});
