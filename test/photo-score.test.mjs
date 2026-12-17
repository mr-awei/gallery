import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

// 离线 AI 多维打分（#5 连拍选片）核心不变量：
// 1) 纯函数四维分合理：清晰图 > 糊图；过曝图曝光分低且不推荐；有人脸才算表情分。
// 2) 真实图片打分写 image_scores，再查 stats / attachPickInfo 能挂回列表项。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-score-'));
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_DATA_DIR = path.join(tmp, 'data');
process.env.TUKU_DEFAULT_STORAGE_DIR = path.join(tmp, 'storage');
process.env.TUKU_THUMB_WIDTH = '320';

const { computeScores, scoreImage, scoreBatch, scoreStats, attachPickInfo } = await import('../server/lib/photo-score.js');
const { importLocalImages } = await import('../server/importer.js');
const { db } = await import('../server/db.js');

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows：sqlite 句柄未释放时删不掉 */
  }
});

/** 确定性伪随机噪声图（高频细节，清晰度高） */
function noiseGray(w, h, seed = 1) {
  const g = new Uint8Array(w * h);
  let s = seed >>> 0;
  for (let i = 0; i < g.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    g[i] = 40 + (s >>> 24) % 180;
  }
  return g;
}
/** 3×3 均值模糊（模拟失焦），绕 3 遍 */
function blurGray(g, w, h) {
  let cur = g;
  for (let k = 0; k < 3; k++) {
    const out = new Uint8Array(g.length);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        let s = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += cur[(y + dy) * w + x + dx];
        out[y * w + x] = Math.round(s / 9);
      }
    }
    cur = out;
  }
  return cur;
}

test('清晰度：高频噪声图显著高于模糊图', () => {
  const W = 96;
  const H = 96;
  const sharpG = noiseGray(W, H, 7);
  const blurG = blurGray(sharpG, W, H);
  const a = computeScores({ gray: sharpG, w: W, h: H });
  const b = computeScores({ gray: blurG, w: W, h: H });
  assert.ok(a.sharpness > 60, `sharp=${a.sharpness}`);
  assert.ok(b.sharpness < a.sharpness - 20, `sharp ${a.sharpness} vs blur ${b.sharpness}`);
});

test('曝光：全白过曝图曝光分很低且不推荐', () => {
  const W = 64;
  const H = 64;
  const white = new Uint8Array(W * H).fill(255);
  const s = computeScores({ gray: white, w: W, h: H });
  assert.ok(s.exposure < 25, `exposure=${s.exposure}`);
  assert.equal(s.recommend, false);
  const dark = new Uint8Array(W * H).fill(2);
  assert.ok(computeScores({ gray: dark, w: W, h: H }).exposure < 25);
});

test('表情：表情模型分才折算，无表情/未跑模型为 -1 且不压低综合分', () => {
  const W = 64;
  const H = 64;
  const flat = new Uint8Array(W * H).fill(128);
  const noFace = computeScores({ gray: flat, w: W, h: H });
  assert.equal(noFace.expression, -1);
  const withFace = computeScores({ gray: flat, w: W, h: H, expression: 90 });
  assert.equal(withFace.expression, 90);
  assert.ok(withFace.overall > noFace.overall, '表情好应拉高综合分');
});

test('构图：居中主体比偏心主体分高', () => {
  const W = 90;
  const H = 90;
  // 中心一个亮块（带边缘能量）
  const center = new Uint8Array(W * H).fill(20);
  for (let y = 35; y < 55; y++) for (let x = 35; x < 55; x++) center[y * W + x] = 230;
  // 同一亮块贴到右下角
  const corner = new Uint8Array(W * H).fill(20);
  for (let y = 75; y < 88; y++) for (let x = 75; x < 88; x++) corner[y * W + x] = 230;
  const a = computeScores({ gray: center, w: W, h: H });
  const b = computeScores({ gray: corner, w: W, h: H });
  assert.ok(a.composition > b.composition, `center ${a.composition} vs corner ${b.composition}`);
});

test('真实图片：噪点图推荐，模糊+过曝图不推荐；写库后 stats/attachPickInfo 能挂回', async () => {
  const dir = path.join(tmp, 'pics');
  fs.mkdirSync(dir, { recursive: true });
  const W = 480;
  const H = 360;
  const raw = Buffer.alloc(W * H * 3);
  let s = 12345;
  for (let i = 0; i < raw.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    raw[i] = 50 + (s >>> 24) % 160;
  }
  const goodFile = path.join(dir, 'good.jpg');
  await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 92 }).toFile(goodFile);
  const badFile = path.join(dir, 'bad.jpg');
  await sharp({ create: { width: W, height: H, channels: 3, background: '#ffffff' } })
    .blur(6)
    .jpeg({ quality: 92 })
    .toFile(badFile);

  const r = await importLocalImages({ dirs: [dir] });
  assert.equal(r.errors, 0, JSON.stringify(r));
  const goodId = db.prepare('SELECT id FROM images WHERE abs_path = ?').get(goodFile).id;
  const badId = db.prepare('SELECT id FROM images WHERE abs_path = ?').get(badFile).id;

  const gs = await scoreImage(goodId, goodFile);
  const bs = await scoreImage(badId, badFile);
  assert.ok(gs && bs);
  assert.equal(gs.recommend, true, JSON.stringify(gs));
  assert.equal(bs.recommend, false, JSON.stringify(bs));
  assert.ok(gs.overall > bs.overall);

  const st = scoreStats();
  assert.equal(st.scored, 2);
  assert.equal(st.recommend, 1);

  const items = attachPickInfo([{ id: goodId }, { id: badId }, { id: 999999 }]);
  assert.equal(items[0].pick.recommend, true);
  assert.equal(items[0].pick.overall, gs.overall);
  assert.equal(items[1].pick.recommend, false);
  assert.equal(items[2].pick, null);

  // 批量打分：新图入库后不带 ids 只打未打分的
  const extraFile = path.join(dir, 'extra.jpg');
  await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).jpeg().toFile(extraFile);
  await importLocalImages({ dirs: [dir] });
  const before = scoreStats().unscored;
  assert.ok(before >= 1);
  const batch = await scoreBatch({ limit: 10 });
  assert.equal(batch.remain, 0, JSON.stringify(batch));
  assert.ok(batch.done >= 1);
});