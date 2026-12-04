// @ts-check
/**
 * 本地零样本打标：不配置任何 AI 供应商、断网也能给素材打上大类标签。
 *
 * 原理：CLIP 的图像塔与文本塔落在同一投影空间，把「一张猫的照片」这类短语编码成
 * 向量，与图片向量算余弦 —— 谁高就是谁。这是零样本分类，不是「AI 猜你想什么」：
 * 只会从下面这份固定清单里选，选不中的（余弦太低）宁可不打标，也不硬塞一个错的。
 *
 * 上一版的真实缺陷（用户实测反馈「人物被打成产品」）：
 *  1. 只比单张整图向量，白底人像照的背景占比大，最容易偏向「白底图/产品图」；
 *  2. 56 个标签平铺竞争，没有任何互斥关系，人物照可以同时拿到「首饰 + 产品图」；
 *  3. 阈值一刀切，没有考虑「这张图到底属于哪一类」。
 *
 * 现在的做法（对齐社区零样本打标的主流工程实践）：
 *  - 先用 content-detect 判出内容类型（双视图 + 人脸先验），类型是硬约束：
 *    人物照里的「产品图/白底图/标志/3D 渲染」直接不打；
 *  - 打分同样走双视图（整图 + 62% 中心裁切）取平均，主体小的图不再被背景带偏；
 *  - 类型相符的标签给满权重，跨类型的轻微衰减，不符的直接排除；
 *  - 判定出了类型时，保证给一个「锚标签」（人像 / 风景 / 产品图 …），
 *    避免「类型对了但一个代表性标签都没打上」。
 *
 * 与外部 AI 的关系：外部 AI 仍能给出更细的描述（场景、风格、物体关系），
 * 但它是可选的；这条路径保证「没配 key / 断网」时自动标签不是不可用。
 */
import * as clip from '../clip.js';
import * as siglip from './siglip.js';
import { db } from '../db.js';
import * as lib from '../library.js';
import { classifyImage, centerCropBuffer } from './content-detect.js';
import { tagAllowedForKind, tagKindWeight, OTHER_KIND } from './content-type.js';

/**
 * 标签清单：tag 是落到库里中文名，prompt 是给文本塔的英文短语。
 * 英文短语比中文命中率明显高（CLIP 训练集以英文为主），但用户看到的仍是中文标签。
 * 与内容类型的相容关系在 content-type.js 的 TAG_KINDS / TAG_EXCLUDE 里统一维护。
 */
export const LOCAL_TAGS = [
  { tag: '人像', prompt: 'a portrait photo of a person' },
  { tag: '多人合影', prompt: 'a group photo of many people' },
  { tag: '自拍', prompt: 'a selfie taken with a phone' },
  { tag: '猫', prompt: 'a photo of a cat' },
  { tag: '狗', prompt: 'a photo of a dog' },
  { tag: '鸟', prompt: 'a photo of a bird' },
  { tag: '野生动物', prompt: 'a photo of a wild animal in nature' },
  { tag: '风景', prompt: 'a landscape photo of scenery' },
  { tag: '海景', prompt: 'a photo of the ocean and beach' },
  { tag: '山景', prompt: 'a photo of mountains' },
  { tag: '天空', prompt: 'a photo of the sky and clouds' },
  { tag: '夜景', prompt: 'a night photo of a city with lights' },
  { tag: '日落', prompt: 'a sunset or sunrise photo' },
  { tag: '雪景', prompt: 'a photo of snow in winter' },
  { tag: '森林', prompt: 'a photo of a forest with trees' },
  { tag: '花', prompt: 'a close up photo of flowers' },
  { tag: '植物', prompt: 'a photo of a plant or leaves' },
  { tag: '食物', prompt: 'a photo of food on a plate' },
  { tag: '咖啡', prompt: 'a photo of a cup of coffee' },
  { tag: '饮品', prompt: 'a photo of a drink in a glass' },
  { tag: '建筑', prompt: 'a photo of a building or architecture' },
  { tag: '室内', prompt: 'an indoor photo of a room' },
  { tag: '街道', prompt: 'a photo of a city street' },
  { tag: '交通工具', prompt: 'a photo of a car or vehicle' },
  { tag: '飞机', prompt: 'a photo of an airplane' },
  { tag: '火车', prompt: 'a photo of a train' },
  { tag: '船', prompt: 'a photo of a boat on water' },
  { tag: '家具', prompt: 'a photo of furniture in a room' },
  { tag: '服装', prompt: 'a photo of clothes or fashion' },
  { tag: '鞋子', prompt: 'a photo of shoes' },
  { tag: '包', prompt: 'a photo of a bag or handbag' },
  { tag: '首饰', prompt: 'a photo of jewelry' },
  { tag: '化妆品', prompt: 'a photo of cosmetics or skincare products' },
  { tag: '电子产品', prompt: 'a photo of an electronic device' },
  { tag: '手机', prompt: 'a photo of a smartphone' },
  { tag: '电脑', prompt: 'a photo of a laptop or computer' },
  { tag: '截图', prompt: 'a screenshot of a computer or phone interface' },
  { tag: '文字', prompt: 'an image containing a lot of text' },
  { tag: '图表', prompt: 'a chart or infographic with data' },
  { tag: '文档', prompt: 'a scanned document or paper page' },
  { tag: '海报', prompt: 'a poster or flyer design' },
  { tag: '标志', prompt: 'a logo on a plain background' },
  { tag: '插画', prompt: 'an illustration or digital drawing' },
  { tag: '动漫', prompt: 'an anime style illustration' },
  { tag: '游戏', prompt: 'a video game screenshot' },
  { tag: '3D渲染', prompt: 'a 3d render of an object' },
  { tag: '白底图', prompt: 'a product photo on a pure white background' },
  { tag: '产品图', prompt: 'a commercial product photography shot' },
  { tag: '室内设计', prompt: 'an interior design photo of a decorated room' },
  { tag: '婚礼', prompt: 'a wedding photo' },
  { tag: '运动', prompt: 'a sports action photo' },
  { tag: '音乐', prompt: 'a photo of a musical instrument' },
  { tag: '书', prompt: 'a photo of a book' },
  { tag: '玩具', prompt: 'a photo of a toy' },
  { tag: '纹理', prompt: 'a close up texture or pattern' },
  { tag: '抽象', prompt: 'an abstract colorful composition' },
];

/** 类型 → 代表性标签：判出类型后至少给它一个，避免「类型对了却一个标签都没打」 */
const KIND_ANCHOR = {
  person: '人像',
  landscape: '风景',
  product: '产品图',
  food: '食物',
  architecture: '建筑',
  anime: '动漫',
  document: '截图',
};

/** 文本向量缓存：50 多条短语只编码一次，之后每张图都是一次点积 */
let labelVecs = null;

async function ensureLabelVecs() {
  if (labelVecs) return labelVecs;
  labelVecs = await clip.embedTexts(LOCAL_TAGS.map((l) => l.prompt));
  return labelVecs;
}

function cosine(a, b) {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/**
 * 双视图输入：整图 + 62% 中心裁切。
 * 裁切失败（图太小 / 解码异常）就只用整图，不阻断打标。
 */
async function viewInputs(absPath) {
  const out = [absPath];
  try {
    const crop = await centerCropBuffer(absPath);
    if (crop) out.push(crop);
  } catch {
    /* 只用整图 */
  }
  return out;
}

/**
 * CLIP 双视图特征：整图优先复用已入库向量，裁切视图现算。
 * 逐视图算余弦再取平均：先平均向量会让不同视角互相抵消，余弦分布被压平。
 */
async function clipViewVecs(imageId, absPath) {
  const full = clip.getEmbedding(imageId) || (await clip.embedImage(absPath));
  if (!clip.getEmbedding(imageId)) clip.saveEmbedding(imageId, full);
  const out = [full];
  try {
    const crop = await centerCropBuffer(absPath);
    if (crop) out.push(await clip.embedImage(crop));
  } catch {
    /* 只用整图 */
  }
  return out;
}

/**
 * SigLIP 双视图打分：每个视图单独出「短语 → 概率」，逐视图平均。
 * 与 CLIP 的融合口径一致（先各自打分再平均），不把两个视图的分数相乘或取最大。
 */
async function siglipViewScores(inputs, prompts) {
  const maps = await Promise.all(inputs.map((i) => siglip.scoreLabels(i, prompts).catch(() => null)));
  const valid = maps.filter(Boolean);
  if (!valid.length) throw new Error('SigLIP 打分失败');
  return prompts.map((p) => valid.reduce((a, m) => a + (m.get(p) || 0), 0) / valid.length);
}

/**
 * 猜一张图的标签。
 * @param {number} imageId
 * @param {{top?:number, minCos?:number, minScore?:number, content?:{kind:string,confidence:number}}} [opts]
 * @returns {Promise<{tags:string[], scores:{tag:string, cos:number}[], kind:string, kindLabel:string, kindConfidence:number, engine:string}>}
 */
export async function guessTags(imageId, { top = 3, minCos = 0.24, minScore = 0.12, content = null } = {}) {
  const id = Number(imageId) || 0;
  const row = db.prepare('SELECT id, abs_path FROM images WHERE id = ?').get(id);
  if (!row) throw new Error('图片不存在');

  // 内容类型：调用方（批量）已经算过的直接复用，避免每张图重复分类
  const info = content || (await classifyImage({ imageId: id, absPath: row.abs_path }).catch(() => null));
  const kind = info?.kind || OTHER_KIND.id;

  // 打标引擎：装了 SigLIP 就用它（sigmoid 概率，多标签更准），否则退回 CLIP 余弦
  const useSig = siglip.siglipReady();
  const prompts = LOCAL_TAGS.map((l) => l.prompt);
  const inputs = await viewInputs(row.abs_path);
  let raw;
  if (useSig) {
    raw = await siglipViewScores(inputs, prompts);
  } else {
    const [vecs, views] = await Promise.all([ensureLabelVecs(), clipViewVecs(id, row.abs_path)]);
    raw = LOCAL_TAGS.map((_, i) => views.reduce((acc, v) => acc + cosine(v, vecs[i]), 0) / views.length);
  }
  const floor = useSig ? Math.max(0.03, Number(minScore) || 0.12) : Number(minCos) || 0.24;

  const scores = LOCAL_TAGS.map((l, i) => ({
    tag: l.tag,
    raw: raw[i],
    cos: raw[i] * tagKindWeight(l.tag, kind),
    allowed: tagAllowedForKind(l.tag, kind),
  }));

  const pool = scores.filter((s) => s.allowed).sort((a, b) => b.cos - a.cos);
  const limit = Math.max(1, Math.min(6, Number(top) || 3));
  const picked = pool.filter((s) => s.cos >= floor).slice(0, limit);

  // 锚标签：类型置信度足够、且锚标签本身不算太离谱时补上
  const anchor = KIND_ANCHOR[kind];
  if (anchor && !picked.some((p) => p.tag === anchor)) {
    const hit = pool.find((p) => p.tag === anchor);
    if (hit && hit.cos >= floor * 0.8) {
      picked.unshift(hit);
      if (picked.length > limit) picked.length = limit;
    }
  }

  return {
    tags: picked.map((p) => p.tag),
    scores: scores
      .filter((s) => s.allowed)
      .sort((a, b) => b.cos - a.cos)
      .slice(0, 8)
      .map((s) => ({ tag: s.tag, cos: Number(s.cos.toFixed(4)) })),
    kind,
    kindLabel: info?.label || '',
    kindConfidence: Number(info?.confidence) || 0,
    engine: useSig ? 'siglip' : 'clip',
  };
}

/**
 * 批量给最近素材打本地标签。
 * 已有标签不重复加；dryRun 只回报「会打什么」，方便先看准确率。
 * @param {{limit?:number, top?:number, minCos?:number, minScore?:number, dryRun?:boolean}} [opts]
 */
export async function tagBatch({ limit = 20, top = 3, minCos = 0.24, minScore = 0.12, dryRun = true } = {}) {
  if (!clip.clipReady() && !clip.textEncoderReady() && !siglip.siglipReady()) {
    return { ok: false, error: '本地视觉模型未就绪：先在设置里下载 CLIP 或 SigLIP（之后离线可用）', done: 0, added: 0, remain: 0 };
  }
  const n = Math.max(1, Math.min(200, Number(limit) || 20));
  // 优先处理还没打标签的：打过的再跑一遍只是重复劳动
  const rows = db
    .prepare(
      `SELECT id, tags FROM images
        WHERE (tags = '' OR tags IS NULL) AND abs_path <> ''
        ORDER BY id DESC LIMIT ?`
    )
    .all(n);
  let added = 0;
  const samples = [];
  for (const row of rows) {
    // 分类一次，本张图的标签打分与展示都用同一份结论
    const content = await classifyImage({ imageId: row.id }).catch(() => null);
    const { tags, kind, kindLabel, engine } = await guessTags(row.id, { top, minCos, minScore, content });
    if (!tags.length) continue;
    samples.push({ id: row.id, tags, kind, kindLabel, engine });
    if (dryRun) continue;
    const cur = String(row.tags || '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const merged = [...new Set([...cur, ...tags])];
    if (merged.length === cur.length) continue;
    lib.setTags(row.id, merged);
    added++;
  }
  const remain = Number(
    db.prepare("SELECT COUNT(*) AS n FROM images WHERE (tags = '' OR tags IS NULL) AND abs_path <> ''").get()?.n || 0
  );
  // kinds：让「预演」界面能说明「这张被判断成人物，所以没打产品标签」
  return { ok: true, done: rows.length, added, remain, samples: samples.slice(0, 10), dryRun };
}
