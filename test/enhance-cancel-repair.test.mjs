import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { deblurBuffer, richardsonLucyAsync } from '../server/lib/deblur.js';
import { tuneAdaptiveFinish } from '../server/lib/enhance-adaptive.js';

function makeTexture(w, h, seed = 1) {
  const buf = Buffer.alloc(w * h * 3);
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const grid = (Math.floor(x / 12) + Math.floor(y / 12)) % 2 ? 180 : 70;
      const v = Math.max(0, Math.min(255, Math.round(grid + (rnd() - 0.5) * 120)));
      const i = (y * w + x) * 3;
      buf[i] = v;
      buf[i + 1] = Math.max(0, Math.min(255, v - 10));
      buf[i + 2] = Math.max(0, Math.min(255, 255 - v));
    }
  }
  return buf;
}

test('richardsonLucyAsync：中途取消会立刻抛 AbortError', async () => {
  const w = 256;
  const h = 256;
  const luma = new Float32Array(w * h).fill(0.5);
  const ac = new AbortController();
  await assert.rejects(
    richardsonLucyAsync(luma, w, h, {
      sigma: 1.2,
      iterations: 20,
      onStep: () => ac.abort(),
      signal: ac.signal,
    }),
    (err) => err?.name === 'AbortError'
  );
});

test('deblurBuffer：处理中取消会拒绝并抛 AbortError（不再堵死事件循环）', async () => {
  const w = 640;
  const h = 640;
  const img = await sharp(makeTexture(w, h, 5), { raw: { width: w, height: h, channels: 3 } })
    .png()
    .toBuffer();
  const ac = new AbortController();
  const p = deblurBuffer(img, {
    width: w,
    height: h,
    format: 'png',
    algorithm: 'deblur-detail',
    signal: ac.signal,
  });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(p, (err) => err?.name === 'AbortError');
});

test('deblurBuffer：不同图逐图实测选出不同参数（自适应而非固定）', async () => {
  const w = 192;
  const h = 192;
  const cleanPng = await sharp(makeTexture(w, h, 7), { raw: { width: w, height: h, channels: 3 } })
    .png()
    .toBuffer();
  const blurred = await sharp(cleanPng).blur(1.8).png().toBuffer();
  const raw = makeTexture(w, h, 99);
  for (let i = 0; i < raw.length; i++) {
    raw[i] = Math.max(0, Math.min(255, raw[i] + ((i * 37) % 61) - 30));
  }
  const noisy = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();

  const a = await deblurBuffer(blurred, { width: w, height: h, format: 'png', algorithm: 'deblur-detail' });
  const b = await deblurBuffer(noisy, { width: w, height: h, format: 'png', algorithm: 'deblur-detail' });
  assert.equal(a.plan.adaptive, true);
  assert.equal(b.plan.adaptive, true);
  const sa = `${a.plan.sigma}|${a.plan.iterations}|${a.plan.strength}|${JSON.stringify(a.plan.polish)}|${JSON.stringify(a.plan.refine)}`;
  const sb = `${b.plan.sigma}|${b.plan.iterations}|${b.plan.strength}|${JSON.stringify(b.plan.polish)}|${JSON.stringify(b.plan.refine)}`;
  assert.notEqual(sa, sb, '不同退化程度的图不应落回同一组固定参数');
});

test('tuneAdaptiveFinish：已取消的信号不会被 catch 吞掉变成兜底参数', async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    tuneAdaptiveFinish({
      input: Buffer.from('not-an-image'),
      kind: 'other',
      signal: ac.signal,
    }),
    (err) => err?.name === 'AbortError'
  );
});