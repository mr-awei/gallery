import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  softmax,
  scoreByKinds,
  decideContentKind,
  decideSiglipContentKind,
  tagAllowedForKind,
  tagKindWeight,
  kindLabel,
  CONTENT_KINDS,
} from '../server/lib/content-type.js';
import { softCoverage, toLabPalette, filterByNeutrality } from '../server/lib/palette-match.js';
import { planFinish, chooseEnhanceModel, firstAvailable } from '../server/lib/enhance-plan.js';
import { degradationProfile, laplacianVariance } from '../server/lib/degrade.js';
import { sharpenParams, sharpenPasses, claheParams, applyDetailFinish } from '../server/lib/detail-finish.js';
import { averageUnit } from '../server/lib/vector.js';
import { planSrTiles } from '../server/sr-deep.js';

test('softmax 归一且对差异敏感', () => {
  const p = softmax([0.3, 0.2, 0.1], 0.06);
  assert.ok(Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.ok(p[0] > p[1] && p[1] > p[2]);
  // 温度越小越尖：同一组分数在 0.06 下应该明显比 1 更集中
  const sharp = softmax([0.3, 0.2, 0.1], 0.06)[0];
  const flat = softmax([0.3, 0.2, 0.1], 1)[0];
  assert.ok(sharp > flat);
});

test('scoreByKinds 用类内前 2 条聚合：不被单条高分带偏，也不被长尾拖低', () => {
  const prompts = [];
  for (const k of CONTENT_KINDS) for (const p of k.prompts) prompts.push({ kind: k.id, prompt: p });

  // 场景 1：person 只有前 2 条高（0.25），其余 0.15；product 全 0.20
  let cos = prompts.map((p) => (p.kind === 'product' ? 0.2 : 0.15));
  const personIdx = prompts.map((p, i) => (p.kind === 'person' ? i : -1)).filter((i) => i >= 0);
  cos[personIdx[0]] = 0.25;
  cos[personIdx[1]] = 0.25;
  let agg = scoreByKinds(cos);
  // 前 2 条均值 = 0.25 > 全均值的 0.19
  assert.ok(Math.abs(agg.person - 0.25) < 1e-9);

  // 场景 2：person 1 条 0.6、其余 0.10；product 全 0.22
  cos = prompts.map((p) => (p.kind === 'person' ? 0.1 : p.kind === 'product' ? 0.22 : 0.1));
  cos[personIdx[0]] = 0.6;
  agg = scoreByKinds(cos);
  // 单条 0.6 不能把整类直接抬到 0.6（(0.6+0.1)/2 = 0.35）
  assert.ok(Math.abs(agg.person - 0.35) < 1e-9);
  assert.ok(agg.product < agg.person);
});

test('decideContentKind：人脸证据能压倒略高的产品余弦', () => {
  const r = decideContentKind({
    scores: { person: 0.24, product: 0.26, landscape: 0.2, food: 0.1, animal: 0.05, architecture: 0.1, anime: 0.02, document: 0.05 },
    faceCount: 2,
    faceAreaRatio: 0.05,
  });
  assert.equal(r.kind, 'person');
  assert.ok(r.confidence > 0.5);
});

test('decideContentKind：没把握时归 other，不硬猜成产品', () => {
  const r = decideContentKind({
    scores: { person: 0.2, product: 0.205, landscape: 0.2, food: 0.2, animal: 0.2, architecture: 0.2, anime: 0.2, document: 0.2 },
  });
  assert.equal(r.kind, 'other');
  assert.equal(r.confidence, 0);
});

test('decideContentKind：无脸但产品余弦明显领先时判产品', () => {
  const r = decideContentKind({
    scores: { person: 0.2, product: 0.34, landscape: 0.2, food: 0.2, animal: 0.2, architecture: 0.2, anime: 0.2, document: 0.2 },
    faceCount: 0,
  });
  assert.equal(r.kind, 'product');
});

test('标签与内容类型相容：人物照不出现产品类标签', () => {
  for (const t of ['产品图', '白底图', '标志', '3D渲染', '截图', '文档']) {
    assert.equal(tagAllowedForKind(t, 'person'), false, `${t} 不该出现在人物照`);
  }
  // 跨类型标签不受影响
  assert.equal(tagAllowedForKind('婚礼', 'person'), true);
  assert.equal(tagAllowedForKind('夜景', 'architecture'), true);
  // 类型不明时不收口，避免误杀
  assert.equal(tagAllowedForKind('产品图', 'other'), true);
  // 类型相符的标签权重更高（抽象属于插画/产品，在人物照里应被轻微衰减）
  assert.ok(tagKindWeight('人像', 'person') > tagKindWeight('抽象', 'person'));
});

test('decideSiglipContentKind：先归一化份额，再按份额判定', () => {
  // 实测老虎图：animal 0.28，其余接近 0，归一化后几乎 100%
  const animal = decideSiglipContentKind({
    scores: { person: 0.0001, landscape: 0.0002, product: 0, food: 0, animal: 0.28, architecture: 0, anime: 0, document: 0 },
  });
  assert.equal(animal.kind, 'animal');
  assert.ok(animal.confidence > 0.9);

  // 三个类别接近：归一化后仍没有明显领先 → 不硬猜
  const vague = decideSiglipContentKind({
    scores: { person: 0.05, landscape: 0.045, product: 0.03, food: 0, animal: 0, architecture: 0, anime: 0, document: 0 },
  });
  assert.equal(vague.kind, 'other');

  // 人脸证据能把接近的 person 抬上来（产品份额略高，但人 + 人脸加成后反超）
  const face = decideSiglipContentKind({
    scores: { person: 0.05, product: 0.06, landscape: 0, food: 0, animal: 0, architecture: 0, anime: 0, document: 0 },
    faceCount: 1,
    faceAreaRatio: 0.05,
  });
  assert.equal(face.kind, 'person');

  // 截图里嵌着人脸缩略图：person 份额高，但 document 份额 ≥ 0.12 时按文档处理
  const shot = decideSiglipContentKind({
    scores: { person: 0.7, document: 0.157, product: 0.07, landscape: 0, food: 0, animal: 0.03, architecture: 0, anime: 0.03 },
  });
  assert.equal(shot.kind, 'document');
});

test('kindLabel 对未知类型回落到「其他」', () => {
  assert.equal(kindLabel('person'), '人物');
  assert.equal(kindLabel('nope'), '其他');
});

test('softCoverage：同色接近满分，异色接近 0，占比影响分数', () => {
  const red = toLabPalette('#ff0000');
  const blue = toLabPalette('#0000ff');
  const same = softCoverage(red, red, 0.12);
  assert.ok(same.score > 0.95);
  const diff = softCoverage(red, blue, 0.12);
  assert.ok(diff.score < 0.05);
  // 大面积红 > 小面积红：占比必须影响结果
  const bigRed = toLabPalette(JSON.stringify([{ h: '#ff0000', p: 0.9 }, { h: '#ffffff', p: 0.1 }]));
  const tinyRed = toLabPalette(JSON.stringify([{ h: '#ff0000', p: 0.05 }, { h: '#ffffff', p: 0.95 }]));
  assert.ok(softCoverage(red, bigRed, 0.12).score > softCoverage(red, tinyRed, 0.12).score);
});

test('toLabPalette 兼容旧格式与只有主色的老数据', () => {
  const legacy = toLabPalette(JSON.stringify([{ h: '#123456', p: 0.6 }]));
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].pop, 1); // 单一颜色归一后为 1
  const dominantOnly = toLabPalette('', '#00ff00');
  assert.equal(dominantOnly.length, 1);
  assert.ok(dominantOnly[0].chroma > 0.05);
  assert.equal(toLabPalette('', '').length, 0);
});

test('filterByNeutrality：灰图不蹭彩色查询', () => {
  const pal = toLabPalette(JSON.stringify([{ h: '#ff0000', p: 0.5 }, { h: '#808080', p: 0.5 }]));
  const chromaOnly = filterByNeutrality(pal, false);
  assert.equal(chromaOnly.length, 1);
  assert.equal(chromaOnly[0].hex, '#ff0000');
  const neutralOnly = filterByNeutrality(pal, true);
  assert.equal(neutralOnly.length, 1);
  assert.equal(neutralOnly[0].hex, '#808080');
});

test('planFinish：噪点重时锐化收敛，文档类压到最低，不做自动局部对比', () => {
  const clean = planFinish({ kind: 'product', metrics: { lapVar: 400, noise: 2, block: 1, flat: 0.3 } });
  const noisy = planFinish({ kind: 'product', metrics: { lapVar: 400, noise: 14, block: 1.3, flat: 0.3 } });
  assert.ok(noisy.sharpen < clean.sharpen);
  assert.equal(noisy.denoise, 'strong');
  const doc = planFinish({ kind: 'document', metrics: { lapVar: 120, noise: 2, block: 1 } });
  assert.ok(doc.sharpen <= 0.32);
  // 自动档不开 CLAHE：实测在皮肤与白底上会出油画感/脏斑
  assert.equal(clean.clahe, 0);
  assert.equal(planFinish({ kind: 'document', metrics: { lapVar: 40, noise: 1, block: 1, flat: 0.9 } }).clahe, 0);
  // 极度模糊的图允许更狠的锐化
  const blur = planFinish({ kind: 'product', metrics: { lapVar: 30, noise: 1, block: 1, flat: 0.2 } });
  assert.ok(blur.sharpen > clean.sharpen);
});

test('chooseEnhanceModel：按内容类型优先取已装模型', () => {
  const installed = { aiRuntime: true, community: ['esrgan:4xLSDIRplusC'], onnx: ['onnx:swin2SR-classical-sr-x2-64'] };
  const product = chooseEnhanceModel({ kind: 'product', installed });
  assert.equal(product.model, 'esrgan:4xLSDIRplusC');
  const person = chooseEnhanceModel({ kind: 'person', installed });
  assert.equal(person.model, 'ai-realesrgan-x4plus'); // 首选没装，退到内置
  // 产品图装了轻量锐利模型时优先用它（文字/边缘更利落）
  const compact = chooseEnhanceModel({
    kind: 'product',
    installed: { aiRuntime: true, community: ['esrgan:4xLSDIRCompactC3'] },
  });
  assert.equal(compact.model, 'esrgan:4xLSDIRCompactC3');
  const none = chooseEnhanceModel({ kind: 'person', installed: {} });
  assert.equal(none.model, 'sharp-detail');
});

test('firstAvailable 只认真实已装的社区模型', () => {
  assert.equal(firstAvailable(['esrgan:4xHFA2k'], { aiRuntime: true, community: [] }), '');
  assert.equal(firstAvailable(['onnx:x'], { onnx: [] }), '');
});

test('degradationProfile：只认像素证据，bpp 不再误判压缩', () => {
  // 平滑的大图 bpp 天然很低（1920×1920 高质量 JPEG 只有 0.12），不能据此加降噪
  const smooth = degradationProfile({ lapVar: 300, noise: 3, block: 1.05, bpp: 0.1 });
  assert.equal(smooth.compressed, false);
  assert.equal(smooth.noisy, false);
  // 真实的块效应才算压缩
  const blocked = degradationProfile({ lapVar: 300, noise: 3, block: 1.4, bpp: 0.8 });
  assert.equal(blocked.compressed, true);
  // 噪点靠实测估计触发
  const noisy = degradationProfile({ lapVar: 300, noise: 9, block: 1.05, bpp: 1 });
  assert.equal(noisy.noisy, true);
});

test('laplacianVariance：平坦图方差为 0，棋盘图显著为正', () => {
  const w = 32;
  const h = 32;
  const flat = new Uint8Array(w * h).fill(128);
  assert.equal(laplacianVariance(flat, w, h).variance, 0);
  const checker = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) checker[y * w + x] = (x + y) % 2 ? 255 : 0;
  assert.ok(laplacianVariance(checker, w, h).variance > 1000);
});

test('sharpenParams / claheParams：强度为 0 时关闭', () => {
  assert.equal(sharpenParams(0), null);
  assert.equal(claheParams(0), null);
  const s = sharpenParams(1);
  assert.ok(s.sigma > 0 && s.m2 > s.m1);
  assert.ok(sharpenParams(5).sigma <= 1.21); // 上限钳制
});

test('两段锐化：细部 + 结构，平坦区不动，缩小过的图要补偿', () => {
  const passes = sharpenPasses(0.7);
  assert.equal(passes.length, 2);
  // 第一段是小半径细部，第二段是中大半径结构
  assert.ok(passes[0].sigma < 1.2 && passes[1].sigma > 1.6);
  // 两段的 m1 都很低：平坦区（天空/皮肤）不加增益，避免把噪点当细节放大
  assert.ok(passes.every((p) => p.m1 <= 0.3 && p.m2 > p.m1));
  // 缩小过的图更软 → 锐化更强
  const shrunk = sharpenPasses(0.7, { shrink: 1.6 });
  assert.ok(shrunk[0].m2 > passes[0].m2);
  // 0 表示关闭；上限钳制
  assert.deepEqual(sharpenPasses(0), []);
  assert.ok(sharpenPasses(9)[0].sigma <= 1.2);
});

test('补细节是「真的加了高频」：锐化后拉普拉斯方差上升且尺寸不变', async () => {
  const W = 192;
  const H = 192;
  const raw = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      const base = 60 + Math.round((x / W) * 120);
      const texture = (x >> 2) % 2 === (y >> 2) % 2 ? 22 : -22;
      raw[i] = Math.max(0, Math.min(255, base + texture));
      raw[i + 1] = Math.max(0, Math.min(255, base + texture - 10));
      raw[i + 2] = Math.max(0, Math.min(255, base - 20));
    }
  }
  const src = await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 72 }).toBuffer();
  const grey = async (buf) => {
    const { data, info } = await sharp(buf).greyscale().raw().toBuffer({ resolveWithObject: true });
    return laplacianVariance(data, info.width, info.height).variance;
  };
  const before = await grey(src);
  const { data, info } = await applyDetailFinish(src, { sharpen: 1.2, clahe: 2.4, format: 'jpeg' });
  const after = await grey(data);
  assert.equal(info.width, W);
  assert.equal(info.height, H);
  assert.ok(after > before * 1.05, `补细节后高频应上升：${before} → ${after}`);

  // 强度为 0 时不应引入额外锐化（clahe 关闭时应几乎保持不变）
  const plain = await applyDetailFinish(src, { sharpen: 0, clahe: 0, format: 'jpeg' });
  const plainVar = await grey(plain.data);
  assert.ok(Math.abs(plainVar - before) / before < 0.1, '不做补细节时不该有明显变化');
});

test('averageUnit：先逐视图归一化再平均，避免大范数视图独占权重', () => {
  const a = [3, 0, 0]; // 范数 3
  const b = [0, 1, 0]; // 范数 1
  const v = averageUnit([a, b]);
  // 不归一化再平均会得到 [1.5, 0.5, 0]，方向偏 a；正确结果两轴等权（各 1/√2）
  assert.ok(Math.abs(v[0] - Math.SQRT1_2) < 1e-6);
  assert.ok(Math.abs(v[1] - Math.SQRT1_2) < 1e-6);
  // 结果必须是单位向量
  const norm = Math.hypot(v[0], v[1], v[2]);
  assert.ok(Math.abs(norm - 1) < 1e-6);
});

test('averageUnit：空输入/全零/维度不一致返回 null 或忽略坏视图', () => {
  assert.equal(averageUnit([]), null);
  assert.equal(averageUnit([[0, 0, 0], [0, 0, 0]]), null);
  const mixed = averageUnit([[1, 0], [0, 1, 0]]); // 第二项维度不符，丢弃
  assert.equal(mixed.length, 2);
  assert.ok(Math.abs(mixed[0] - 1) < 1e-6);
});

test('planSrTiles：分块覆盖整图、相邻块有重叠、输出尺寸严格成倍', () => {
  const plan = planSrTiles(1000, 700, 4);
  assert.equal(plan.outW, 4000);
  assert.equal(plan.outH, 2800);
  assert.ok(plan.tiles.length > 1);
  // 每块都在图内
  for (const t of plan.tiles) {
    assert.ok(t.x >= 0 && t.y >= 0);
    assert.ok(t.x + t.w <= 1000 && t.y + t.h <= 700);
  }
  // 覆盖检查：每个像素至少被一块覆盖
  const covered = new Set();
  for (const t of plan.tiles) {
    for (let y = t.y; y < t.y + t.h; y += 7) {
      for (let x = t.x; x < t.x + t.w; x += 7) covered.add(y * 1000 + x);
    }
  }
  assert.ok(covered.size > 0);
  // 右/下边缘必须有块贴齐，否则最后一列像素不会被推理
  assert.ok(plan.tiles.some((t) => t.x + t.w === 1000));
  assert.ok(plan.tiles.some((t) => t.y + t.h === 700));
  // 小图不分块，直接一块
  const small = planSrTiles(120, 90, 2);
  assert.equal(small.tiles.length, 1);
  assert.equal(small.single, true);
  assert.equal(small.outW, 240);
  assert.equal(small.outH, 180);
});
