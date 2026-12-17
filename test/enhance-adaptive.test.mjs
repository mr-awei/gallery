import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  toneStats,
  analyzeGray,
  buildCandidates,
  scoreCandidate,
  tuneAdaptiveFinish,
} from '../server/lib/enhance-adaptive.js';
import { planAiPipeline } from '../server/lib/ai-plan.js';

const GUARD = 180_000_000;
const SPEC = { engine: 'realesrgan', scalable: false, maxScale: 4 };

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

async function syntheticJpeg({ noise = 0, lowContrast = false, w = 320, h = 220 } = {}) {
  const rnd = lcg(12345);
  const buf = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const a = lowContrast ? 120 : 60;
      const b = lowContrast ? 150 : 200;
      const base = x < w / 2 ? a : b;
      const stripe = x % 16 < 8 ? 18 : -18;
      const n = Math.floor((rnd() * 2 - 1) * noise);
      const v = Math.max(0, Math.min(255, base + stripe + n));
      buf[i] = v;
      buf[i + 1] = v;
      buf[i + 2] = v;
    }
  }
  return sharp(buf, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 88 }).toBuffer();
}

test('toneStats：纯灰图动态范围为 0，明暗两段图范围拉满', () => {
  const flat = new Uint8Array(100).fill(128);
  const s = toneStats(flat, 10, 10);
  assert.equal(s.range, 0);
  assert.equal(s.mean, 128);
  const split = new Uint8Array(100);
  for (let i = 0; i < 50; i++) split[i] = 30;
  for (let i = 50; i < 100; i++) split[i] = 210;
  assert.equal(toneStats(split, 10, 10).range, 180);
});

test('buildCandidates：噪声重才加去噪，低对比/平坦区才尝试局部对比', () => {
  const clean = buildCandidates({
    kind: 'person',
    metrics: { contrast: 200, mean: 128, noise: 2, flat: 0.2 },
  });
  assert.equal(clean.every((c) => c.denoise === '' && c.clahe === 0), true);

  const noisy = buildCandidates({
    kind: 'landscape',
    metrics: { contrast: 200, mean: 128, noise: 13, flat: 0.2 },
  });
  assert.ok(noisy.some((c) => c.denoise === 'strong'));
  assert.ok(noisy.some((c) => c.denoise === ''));

  const low = buildCandidates({
    kind: 'landscape',
    metrics: { contrast: 80, mean: 60, noise: 2, flat: 0.3 },
  });
  assert.ok(low.some((c) => c.clahe === 1));
  assert.ok(low.some((c) => c.clahe === 2));

  const doc = buildCandidates({
    kind: 'document',
    metrics: { contrast: 220, mean: 128, noise: 14, flat: 0.4 },
  });
  assert.equal(doc.every((c) => c.denoise !== 'strong'), true);
  assert.equal(doc.every((c) => c.sharpen <= 0.5), true);
});

test('buildCandidates：显式模型风格只作先验，极软图仍给出足够空间给更强锐化', () => {
  const softPrior = buildCandidates({
    kind: 'landscape',
    metrics: { lapVar: 45, contrast: 200, mean: 128, noise: 2, flat: 0.2 },
    mode: 'resample',
    baseSharpen: 0.2,
  });
  assert.ok(
    Math.max(...softPrior.map((c) => c.sharpen)) > 0.45,
    '选了柔和档但原图极软时，候选不能全被锁在 0.3 以下'
  );
});

test('analyzeGray：噪点图噪声估计显著高于干净图', () => {
  const w = 64;
  const h = 64;
  const rnd = lcg(7);
  const clean = new Uint8Array(w * h);
  const noisy = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      clean[i] = x < 32 ? 80 : 180;
      noisy[i] = Math.max(0, Math.min(255, clean[i] + Math.floor((rnd() * 2 - 1) * 18)));
    }
  }
  assert.ok(analyzeGray(noisy, w, h).noise > analyzeGray(clean, w, h).noise * 2);
});

test('scoreCandidate：同样噪声下，清晰度提升得分高于原图；噪点放大被惩罚', () => {
  const w = 48;
  const h = 48;
  const rnd = lcg(99);
  const base = new Uint8Array(w * h);
  const sharpened = new Uint8Array(w * h);
  const ruined = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const v = x % 8 < 4 ? 80 : 160;
      base[i] = v;
      sharpened[i] = x % 8 < 4 ? Math.max(0, v - 16) : Math.min(255, v + 16);
      ruined[i] = Math.max(0, Math.min(255, v + Math.floor((rnd() * 2 - 1) * 60)));
    }
  }
  const bs = analyzeGray(base, w, h);
  const ss = analyzeGray(sharpened, w, h);
  const rs = analyzeGray(ruined, w, h);
  const better = scoreCandidate(base, sharpened, w, h, bs, ss, { sharpen: 0.8 });
  const noisy = scoreCandidate(base, ruined, w, h, bs, rs, { sharpen: 0.8, denoise: 'normal' });
  const none = scoreCandidate(base, base, w, h, bs, bs, {});
  assert.ok(better > none, `清晰化得分 ${better} 应高于原图 ${none}`);
  assert.ok(better > noisy, `清晰化得分 ${better} 应高于噪声放大 ${noisy}`);
});

test('tuneAdaptiveFinish：噪点图选中去噪，干净图不去噪；低对比图可尝试局部对比', async () => {
  const noisy = await syntheticJpeg({ noise: 18 });
  const clean = await syntheticJpeg({ noise: 0 });
  const low = await syntheticJpeg({ noise: 0, lowContrast: true });
  const rNoisy = await tuneAdaptiveFinish({ input: noisy, kind: 'landscape', mode: 'resample' });
  const rClean = await tuneAdaptiveFinish({ input: clean, kind: 'landscape', mode: 'resample' });
  const rLow = await tuneAdaptiveFinish({ input: low, kind: 'landscape', mode: 'resample' });
  assert.equal(rNoisy.adaptive, true);
  assert.equal(rClean.adaptive, true);
  assert.ok(['normal', 'strong'].includes(rNoisy.denoise));
  assert.equal(rClean.denoise, '');
  assert.ok(rLow.trail.length > rClean.trail.length || rLow.stats.contrast < 120);
  assert.ok(rLow.sharpen >= 0.2 && rLow.sharpen <= 1.5);
});

test('planAiPipeline：像素实测噪声优先于 bpp，压缩块也能触发降噪', () => {
  const base = {
    curW: 2000,
    curH: 1000,
    targetW: 4000,
    targetH: 2000,
    cuganAvailable: true,
    spec: SPEC,
    guardPixels: GUARD,
  };
  // 高 bpp 但实测噪声低：不能被 bpp 误判成噪点图
  const cleanLowBpp = planAiPipeline({ ...base, bpp: 0.12, noise: 3, block: 1.05 });
  assert.equal(cleanLowBpp.preDenoise, false);
  // 高 bpp 但实测噪声严重：必须降噪，档位按实测强度取强档
  const veryNoisy = planAiPipeline({ ...base, bpp: 1.2, noise: 15, block: 1.05 });
  assert.equal(veryNoisy.preDenoise, true);
  assert.equal(veryNoisy.denoiseLevel, 3);
  // 噪声不高但 JPEG 块效应明显：走中档降噪
  const blocked = planAiPipeline({ ...base, bpp: 1.1, noise: 3, block: 1.4 });
  assert.equal(blocked.preDenoise, true);
  assert.equal(blocked.denoiseLevel, 2);
  assert.equal(blocked.finishDenoise, '');
});