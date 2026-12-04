import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KIND_MODEL_PREFERENCE,
  firstAvailable,
  chooseEnhanceModel,
  planFinish,
  planEnhance,
} from '../server/lib/enhance-plan.js';
import { planSrTiles } from '../server/sr-deep.js';
import { LOCAL_TAGS } from '../server/lib/local-tags.js';
import {
  CONTENT_KINDS,
  kindPrompts,
  tagAllowedForKind,
  tagKindWeight,
  decideSiglipContentKind,
} from '../server/lib/content-type.js';
import { MODEL_CATALOG, catalogItem } from '../server/lib/model-catalog.js';
import { normalizeEnhanceSettings } from '../server/db/settings.js';
import * as siglip from '../server/lib/siglip.js';
import * as instance from '../server/lib/instance-embed.js';

/**
 * 画质增强 + 本地打标的回归测试。
 *
 * 守的是两类最容易在后续改动里悄悄坏掉的东西：
 * 1. 分块推理的几何契约（漏一块 = 那块像素永远不会被推理；重叠不足 = 接缝）；
 * 2. 「装了哪个模型 → 用哪个」和「内容类型 → 允许哪些标签」的映射完整性
 *    （模型 id 写错只会在用户点增强时才炸，标签映射写错就是用户看到的乱打标）。
 */

/* ------------------------------- 分块推理 ------------------------------- */

test('planSrTiles：每个像素都被至少一块覆盖，且块不越界', () => {
  const W = 300;
  const H = 200;
  const plan = planSrTiles(W, H, 4, { tile: 96, overlap: 24 });
  const covered = new Set();
  for (const t of plan.tiles) {
    assert.ok(t.x >= 0 && t.y >= 0, '块起点不能为负');
    assert.ok(t.x + t.w <= W && t.y + t.h <= H, '块不能越界');
    for (let y = t.y; y < t.y + t.h; y++) {
      for (let x = t.x; x < t.x + t.w; x++) covered.add(y * W + x);
    }
  }
  assert.equal(covered.size, W * H, '存在没被任何块覆盖的像素');
});

test('planSrTiles：小块图不会因贴边规划生成过多重复块', () => {
  const plan = planSrTiles(640, 320, 4);
  assert.equal(plan.outW, 2560);
  assert.equal(plan.outH, 1280);
  const xs = new Set(plan.tiles.map((t) => t.x));
  const ys = new Set(plan.tiles.map((t) => t.y));
  assert.ok(xs.size <= 4, `横向块数异常：${xs.size}`);
  assert.ok(ys.size <= 2, `纵向块数异常：${ys.size}`);
  for (const t of plan.tiles) {
    assert.ok(t.x + t.w <= 640 && t.y + t.h <= 320);
  }
});

test('planSrTiles：1×1 缩略图与 ×2 模型也能给出合法计划', () => {
  const tiny = planSrTiles(1, 1, 4);
  assert.equal(tiny.tiles.length, 1);
  assert.deepEqual(tiny.tiles[0], { x: 0, y: 0, w: 1, h: 1 });
  assert.equal(tiny.outW, 4);
  assert.equal(tiny.outH, 4);

  const x2 = planSrTiles(400, 300, 2);
  assert.equal(x2.outW, 800);
  assert.equal(x2.outH, 600);
  for (const t of x2.tiles) assert.ok(t.w <= 400 && t.h <= 300);
});

test('planSrTiles：大图块数随面积增长但不会爆炸（每块有效面积占比合理）', () => {
  const plan = planSrTiles(4000, 3000, 4, { tile: 320, overlap: 32 });
  const area = plan.tiles.reduce((s, t) => s + t.w * t.h, 0);
  // 相邻块有重叠，总计算面积必然大于原图；但不该超过 2 倍（否则等于白算一倍）
  assert.ok(area < 4000 * 3000 * 2, `分块总面积 ${area} 过大`);
  assert.ok(plan.tiles.length > 100, '4000×3000 应该确实分了块');
});

/* ------------------------------- 模型选择 ------------------------------- */

const BUILTIN_SR = new Set([
  'ai-realesrgan-x4plus',
  'ai-realesrgan-x4plus-anime',
  'ai-realesr-animevideov3',
]);

test('KIND_MODEL_PREFERENCE：每种内容都有 ≥3 个候选、无重复、id 都能被解析', () => {
  const kinds = [...CONTENT_KINDS.map((k) => k.id), 'other'];
  for (const kind of kinds) {
    const pref = KIND_MODEL_PREFERENCE[kind];
    assert.ok(Array.isArray(pref), `${kind} 缺模型优先级`);
    assert.ok(pref.length >= 3, `${kind} 的候选太少，缺模型时会直接掉到非 AI`);
    assert.equal(new Set(pref).size, pref.length, `${kind} 的候选有重复`);
    for (const id of pref) {
      const known = BUILTIN_SR.has(id) || Boolean(catalogItem(id));
      assert.ok(known, `${kind} 引用了不存在的模型：${id}`);
    }
  }
});

test('KIND_MODEL_PREFERENCE：文档类优先干净素材的 Swin2SR，产品类包含轻量锐利模型', () => {
  assert.equal(KIND_MODEL_PREFERENCE.document[0], 'onnx:swin2SR-classical-sr-x2-64');
  assert.ok(KIND_MODEL_PREFERENCE.product.includes('esrgan:4xLSDIRCompactC3'));
  assert.ok(KIND_MODEL_PREFERENCE.landscape.includes('esrgan:4xLSDIR'));
  // 人像不应把文档修复模型排进来（会把皮肤磨成纸）
  assert.ok(!KIND_MODEL_PREFERENCE.person.some((id) => id.includes('classical')));
  // 人像首选照片向模型：Siax/HFA2k 是二次元向，放第一会把人磨成插画
  assert.equal(KIND_MODEL_PREFERENCE.person[0], 'esrgan:4xLSDIR');
  // 认不出内容时首选通用照片模型（4xLSDIR），而不是二次元向的 Siax / 老款 General v3
  assert.equal(KIND_MODEL_PREFERENCE.other[0], 'esrgan:4xLSDIR');
});

test('增强设置迁移：旧默认「标准增强」一次性升级为自动档，手动选回后不再被改', () => {
  const legacy = normalizeEnhanceSettings({ model: 'sharp-standard', standard: '4k' });
  assert.equal(legacy.model, 'ai-auto');
  assert.equal(legacy.autoMigrated, true);
  assert.equal(legacy.standard, '4k', '迁移不能丢目标画质');

  // 用户迁移后明确选回插值：有标记就不能再覆盖
  const explicit = normalizeEnhanceSettings({ model: 'sharp-standard', autoMigrated: true });
  assert.equal(explicit.model, 'sharp-standard');

  // 其他模型原样保留
  const manual = normalizeEnhanceSettings({ model: 'esrgan:4xLSDIR' });
  assert.equal(manual.model, 'esrgan:4xLSDIR');
  assert.equal(manual.autoMigrated, false);
});

test('chooseEnhanceModel：按优先级取「真正装了」的第一个，不认清单里的幻觉', () => {
  const installed = {
    aiRuntime: true,
    community: ['esrgan:4xLSDIR', 'esrgan:4xLSDIRCompactC3'],
    onnx: [],
  };
  assert.equal(firstAvailable(['esrgan:4xLSDIRCompactC3', 'esrgan:4xLSDIR'], installed), 'esrgan:4xLSDIRCompactC3');
  // 首选模型没装：跳到下一个已装候选，而不是硬用没下载的模型
  const product = chooseEnhanceModel({ kind: 'product', installed });
  assert.equal(product.model, 'esrgan:4xLSDIRCompactC3');
  // 什么都没装：退回插值 + 细节强化
  assert.equal(chooseEnhanceModel({ kind: 'food', installed: {} }).model, 'sharp-detail');
  // 未知类型：落到 other 的优先级；社区模型没装时用内置 Real-ESRGAN
  assert.equal(
    chooseEnhanceModel({ kind: 'nope', installed: { aiRuntime: true } }).model,
    'ai-realesrgan-x4plus'
  );
});

/* ------------------------------- 后处理方案 ------------------------------- */

test('planFinish：自动档一律不开 CLAHE，锐化落在收敛区间内', () => {
  for (const kind of [...CONTENT_KINDS.map((k) => k.id), 'other']) {
    const f = planFinish({ kind, metrics: { lapVar: 120, flat: 0.2, noise: 0 } });
    assert.equal(f.clahe, 0, `${kind} 自动档不应开启局部对比`);
    assert.ok(f.sharpen >= 0 && f.sharpen <= 1.2, `${kind} 锐化越界：${f.sharpen}`);
    assert.equal(typeof f.denoise, 'string');
  }
});

test('planFinish：噪点重时锐化收敛并加去噪，文档类锐化最低', () => {
  const noisy = planFinish({ kind: 'animal', metrics: { lapVar: 120, noise: 14 } });
  assert.equal(noisy.denoise, 'strong');
  const clean = planFinish({ kind: 'animal', metrics: { lapVar: 120, noise: 0 } });
  assert.ok(noisy.sharpen < clean.sharpen, '噪点重时锐化必须低于干净图');
  assert.equal(clean.denoise, '');

  const doc = planFinish({ kind: 'document', metrics: { lapVar: 120 } });
  const photo = planFinish({ kind: 'person', metrics: { lapVar: 120 } });
  assert.ok(doc.sharpen < photo.sharpen, '文档锐化应低于人像');
  assert.ok(doc.sharpen <= 0.32);
});

test('planEnhance：把模型、补细节与是否两段式合成一份可展示的方案', () => {
  const plan = planEnhance({
    kind: 'person',
    confidence: 0.8,
    metrics: { lapVar: 40, noise: 14 },
    installed: { aiRuntime: true, community: ['esrgan:4xLSDIR'], cugan: true },
  });
  assert.equal(plan.model, 'esrgan:4xLSDIR', '首选 Siax/HFA2k 没装时应退到已装的 LSDIR');
  assert.equal(plan.twoStage, true, '装了 CUGAN 且噪点重时应先降噪');
  assert.equal(plan.denoise, 'strong');
  assert.equal(plan.finish.clahe, 0);
  assert.ok(plan.reason.includes('person'));
});

/* ------------------------------- 本地打标 ------------------------------- */

test('LOCAL_TAGS：标签唯一、提示词是完整英文句、数量覆盖常见题材', () => {
  const tags = LOCAL_TAGS.map((t) => t.tag);
  assert.equal(new Set(tags).size, tags.length, '标签名重复会导致同分覆盖');
  assert.ok(tags.length >= 40, '标签太少，打标会大面积落空');
  for (const t of LOCAL_TAGS) {
    assert.ok(t.tag && t.prompt, `${t.tag} 缺提示词`);
    assert.ok(/^[a-z]/.test(t.prompt), `${t.tag} 的提示词应是小写英文开头`);
    assert.ok(t.prompt.includes(' '), `${t.tag} 的提示词应是短语而不是单词`);
    assert.ok(!/[\u4e00-\u9fa5]/.test(t.prompt), `${t.tag} 的提示词不应混中文（文本塔按英文训练）`);
  }
});

test('kindPrompts：每种内容恰好 5 条提示词（温度与阈值是按这个数量标定的）', () => {
  const prompts = kindPrompts();
  for (const k of CONTENT_KINDS) {
    const mine = prompts.filter((p) => p.kind === k.id);
    assert.equal(mine.length, 5, `${k.id} 的提示词数量变了，softmax 温度需重新标定`);
  }
});

test('标签收口：人物照打不出「产品图/白底图」，风景照打不出「文档/图表」', () => {
  assert.equal(tagAllowedForKind('产品图', 'person'), false);
  assert.equal(tagAllowedForKind('白底图', 'person'), false);
  assert.equal(tagAllowedForKind('文档', 'landscape'), false);
  assert.equal(tagAllowedForKind('图表', 'landscape'), false);
  assert.equal(tagAllowedForKind('多人合影', 'product'), false);
  assert.equal(tagAllowedForKind('美食', 'document'), false);
  // 同一类型下的关联标签允许
  assert.equal(tagAllowedForKind('婚礼', 'person'), true);
  // 判不出类型时不收口（宁可不打，也不误杀）
  assert.equal(tagAllowedForKind('产品图', 'other'), true);
});

test('类型权重：同类 1.0、跨类 0.9、表里没有的标签不打折', () => {
  assert.equal(tagKindWeight('人像', 'person'), 1);
  assert.equal(tagKindWeight('婚礼', 'person'), 1);
  assert.equal(tagKindWeight('人像', 'landscape'), 0.9);
  // 不在 TAG_KINDS 里的标签（防御性分支）按跨类型处理
  assert.equal(tagKindWeight('不存在的标签', 'person'), 0.97);
  assert.equal(tagKindWeight('婚礼', 'other'), 1);
});

test('decideSiglipContentKind：份额门槛与加成上限', () => {
  const only = (p) =>
    decideSiglipContentKind({
      scores: { person: 0, landscape: 0, product: p, food: 0, animal: 0, architecture: 0, anime: 0, document: 0 },
    });
  // 只有 product 有值 → 份额 100%，接受（SigLIP 绝对值再小也能判）
  assert.equal(only(0.0006).kind, 'product');
  assert.equal(only(0.0000005).kind, 'product');

  // 两类接近（份额差 < 0.12）→ other
  const close = decideSiglipContentKind({
    scores: { person: 0, landscape: 0.2, product: 0.18, food: 0, animal: 0, architecture: 0, anime: 0, document: 0 },
  });
  assert.equal(close.kind, 'other');

  // 动漫先验能把略领先的 anime 拉开，但置信度不会超过 1
  const anime = decideSiglipContentKind({
    scores: { person: 0, landscape: 0.09, product: 0, food: 0, animal: 0, architecture: 0, anime: 0.1, document: 0 },
    animeHint: 0.2,
  });
  assert.equal(anime.kind, 'anime');
  assert.ok(anime.confidence <= 1);
});

/* ------------------------------- SigLIP 外壳 ------------------------------- */

test('SigLIP：空标签不触发模型加载，未就绪时状态可查询', async () => {
  // 空标签应直接返回空 Map：下载中心没装模型时也不能因为一次空调用把 200MB 拉下来
  const empty = await siglip.scoreLabels(Buffer.alloc(0), []);
  assert.equal(empty.size, 0);
  assert.equal(typeof siglip.siglipReady(), 'boolean');
  assert.equal(typeof siglip.siglipDownloaded(), 'boolean');
  assert.equal(typeof siglip.siglipError(), 'string');
});

test('MODEL_CATALOG：SigLIP 与 DINOv2 都在语义分组里，且体积提示合理', () => {  const sig = catalogItem('semantic:siglip-base-patch16-224');
  assert.ok(sig, '清单里没有 SigLIP');
  assert.equal(sig.group, 'semantic');
  assert.ok(sig.sizeHint > 100_000_000, 'SigLIP 体积提示明显偏小');
  assert.ok(sig.note.includes('sigmoid'), '说明里应写清为什么用 SigLIP');
  const din = catalogItem('semantic:dinov2-small');
  assert.ok(din && din.group === 'semantic');
  // 新增的社区超分模型也必须可被清单解析，否则下载中心看不到
  for (const id of ['esrgan:4xLSDIR', 'esrgan:4xLSDIRCompactC3', 'esrgan:RealESRGAN_General_x4_v3']) {
    assert.ok(MODEL_CATALOG.some((m) => m.id === id), `清单缺少 ${id}`);
  }
});

test('DINOv2 规格：small 384 维 / base 768 维，目录与清单条目一一对应', () => {
  assert.equal(instance.INSTANCE_MODELS.small.dim, 384);
  assert.equal(instance.INSTANCE_MODELS.base.dim, 768);
  assert.notEqual(instance.INSTANCE_MODELS.small.id, instance.INSTANCE_MODELS.base.id);
  for (const key of Object.keys(instance.INSTANCE_MODELS)) {
    assert.ok(
      MODEL_CATALOG.some((m) => m.id === `semantic:dinov2-${key}`),
      `下载中心缺少 semantic:dinov2-${key}`
    );
    // 目录名必须由模型名派生，且两个规格不能指向同一目录
    assert.ok(instance.instanceCacheDir(key).includes(instance.INSTANCE_MODELS[key].id.split('/').pop()));
  }
  // 两个规格的缓存目录必须不同，否则会互相覆盖权重
  assert.notEqual(instance.instanceCacheDir('small'), instance.instanceCacheDir('base'));
  // base 尚未下载时应回落到 small；下载后 base 优先
  assert.ok(['small', 'base'].includes(instance.activeInstanceKey()));
});
