// @ts-check
/**
 * 内容类型识别（IO 层）：CLIP 双视图零样本分类 + 本地人脸库先验 + 结果缓存。
 *
 * 双视图（整图 + 62% 中心裁切）的理由：整图里主体常常只占一小块，
 * 背景（大片白底、道具、桌面）会把特征拉偏；中心裁切把主体放大后再算一遍，
 * 两路取平均显著降低「白底人物照被打成产品」这类错误。
 *
 * 人脸先验：本地人脸库（SCRFD）已经扫过的图，人脸数就是硬证据 ——
 * 比任何余弦都可靠，因此作为先验注入判定，而不是只当参考。
 *
 * 判定结果是「软」的：置信度低就归 other，下游（增强/打标/搜图）各自决定
 * 要不要使用；这里绝不做「猜一个最像的」。
 */
import fs from 'node:fs';
import sharp from 'sharp';
import { db } from '../db.js';
import * as clip from '../clip.js';
import * as siglip from './siglip.js';
import { CONTENT_KINDS, OTHER_KIND, kindPrompts, scoreByKinds, decideContentKind, decideSiglipContentKind } from './content-type.js';

/**
 * 缓存版本。
 * 装了 SigLIP（权重在盘上）就换一个版本号：旧缓存是纯 CLIP 判定，
 * 不换版本会让「装了更强的模型」对已有图片完全不生效。
 * 用「是否已下载」而不是「是否已加载」：加载状态每次重启都会变，缓存会来回失效。
 */
function modelTag() {
  return siglip.siglipDownloaded() ? 'clip-vit-b32/view2/v1+siglip/v2' : 'clip-vit-b32/view2/v1';
}
/** 中心裁切比例：主体通常落在画面中部，62% 能把主体放大又不会裁掉说明性背景 */
const CENTER_CROP = 0.62;

let promptPromise = null;

/** 全部类别短语的文本向量（只编码一次） */
function promptVectors() {
  if (!promptPromise) {
    promptPromise = clip.embedTexts(kindPrompts().map((p) => p.prompt)).catch((err) => {
      promptPromise = null; // 允许下次重试
      throw err;
    });
  }
  return promptPromise;
}

function cosine(a, b) {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/** 中心裁切视图（失败返回 null，分类退回单视图） */
export async function centerCropBuffer(absPath) {
  try {
    const meta = await sharp(absPath, { failOn: 'none' }).metadata();
    const w = Number(meta.width) || 0;
    const h = Number(meta.height) || 0;
    if (w < 64 || h < 64) return null;
    const cw = Math.max(32, Math.round(w * CENTER_CROP));
    const ch = Math.max(32, Math.round(h * CENTER_CROP));
    const left = Math.max(0, Math.round((w - cw) / 2));
    const top = Math.max(0, Math.round((h - ch) / 2));
    return await sharp(absPath, { failOn: 'none' })
      .rotate()
      .extract({ left, top, width: cw, height: ch })
      .jpeg({ quality: 92 })
      .toBuffer();
  } catch {
    return null;
  }
}

/** 人脸先验：人脸数 + 最大人脸面积占比（比例坐标，与图像尺寸无关） */
export function facePrior(imageId) {
  const id = Number(imageId) || 0;
  if (!id) return { faceCount: 0, faceAreaRatio: 0 };
  try {
    const rows = db
      .prepare('SELECT x1, y1, x2, y2, hidden FROM faces WHERE image_id = ?')
      .all(id);
    let count = 0;
    let area = 0;
    for (const r of rows) {
      if (Number(r.hidden) === 1) continue; // 低质量自动排除的脸不计入证据
      const w = Math.max(0, Number(r.x2) - Number(r.x1));
      const h = Math.max(0, Number(r.y2) - Number(r.y1));
      count++;
      area = Math.max(area, Math.min(1, w * h));
    }
    return { faceCount: count, faceAreaRatio: area };
  } catch {
    return { faceCount: 0, faceAreaRatio: 0 };
  }
}

/** 读缓存（只认当前模型版本，换算法后自动重算） */
export function cachedContent(imageId) {
  const row = db
    .prepare('SELECT kind, confidence, scores, model FROM image_content WHERE image_id = ?')
    .get(Number(imageId) || 0);
  if (!row) return null;
  if (String(row.model || '') !== modelTag()) return null;
  let scores;
  try {
    scores = row.scores ? JSON.parse(row.scores) : {};
  } catch {
    scores = {};
  }
  return { kind: row.kind, confidence: Number(row.confidence) || 0, scores };
}

export function saveContent(imageId, result) {
  db.prepare(
    `INSERT INTO image_content(image_id, kind, confidence, scores, model, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(image_id) DO UPDATE SET
       kind = excluded.kind, confidence = excluded.confidence,
       scores = excluded.scores, model = excluded.model, created_at = excluded.created_at`
  ).run(
    Number(imageId) || 0,
    String(result.kind || OTHER_KIND.id),
    Number(result.confidence) || 0,
    JSON.stringify(result.scores || {}),
    modelTag(),
    new Date().toISOString()
  );
}

/**
 * SigLIP 类别打分：与 CLIP 同一套双视图 + 类内前 2 条均值，只是分数换成 sigmoid 概率。
 * 只在 CLIP 没把握时调用 —— SigLIP 每次要过 40 条短语，比一次 CLIP 打分贵。
 */
async function siglipKindScores(file) {
  const prompts = kindPrompts().map((p) => p.prompt);
  const crop = await centerCropBuffer(file);
  const inputs = crop ? [file, crop] : [file];
  const maps = await Promise.all(inputs.map((i) => siglip.scoreLabels(i, prompts)));
  const merged = prompts.map((_, i) => maps.reduce((a, m) => a + (m.get(prompts[i]) || 0), 0) / maps.length);
  return scoreByKinds(merged);
}

/**
 * 识别一张图的内容类型（带缓存）。
 * CLIP 不可用时返回 other + reason，绝不阻塞调用方：
 * 增强与打标都有「没有类型也能跑」的退路。
 *
 * @param {{imageId?:number, absPath?:string, force?:boolean, save?:boolean}} opts
 */
export async function classifyImage({ imageId = 0, absPath = '', force = false, save = true } = {}) {
  const id = Number(imageId) || 0;
  if (id && !force) {
    const hit = cachedContent(id);
    if (hit) return { ...hit, cached: true };
  }
  if (!clip.clipReady()) {
    return { kind: OTHER_KIND.id, confidence: 0, scores: {}, reason: 'CLIP 模型未就绪，跳过内容识别' };
  }
  let file = absPath;
  if (!file && id) {
    file = db.prepare('SELECT abs_path FROM images WHERE id = ?').get(id)?.abs_path || '';
  }
  if (!file || !fs.existsSync(file)) {
    return { kind: OTHER_KIND.id, confidence: 0, scores: {}, reason: '图片文件不存在，跳过内容识别' };
  }

  const [vecs, cropBuf] = await Promise.all([promptVectors(), centerCropBuffer(file)]);
  const full = await clip.embedImage(file);
  const views = [full];
  if (cropBuf) {
    try {
      views.push(await clip.embedImage(cropBuf));
    } catch {
      /* 裁切视图失败就只用整图 */
    }
  }
  const viewCos = views.map((v) => vecs.map((t) => cosine(v, t)));
  // 视图融合：逐短语取平均余弦（不是先平均向量——不同视图的向量在不同方向，
  // 平均后范数会塌陷，余弦分布被压缩到很窄的区间，softmax 反而更平）
  const merged = vecs.map((_, i) => viewCos.reduce((acc, row) => acc + row[i], 0) / viewCos.length);
  const scores = scoreByKinds(merged);

  const prior = id ? facePrior(id) : { faceCount: 0, faceAreaRatio: 0 };
  let chosen = decideContentKind({ scores, ...prior });
  let engine = 'clip';
  /**
   * 二次判定：CLIP 判成 other 或置信度不足时，让 SigLIP 再看一眼。
   *
   * 只在「CLIP 没把握」时跑，理由有两条：
   * 1. SigLIP 要过 40 条短语，成本比 CLIP 高；
   * 2. CLIP 有把握时换引擎只会引入不一致，而不是提升。
   * SigLIP 也判不出（other）就保留 CLIP 的结论 —— 两边都没把握时，other 更诚实。
   */
  if (siglip.siglipDownloaded() && (chosen.kind === OTHER_KIND.id || chosen.confidence < 0.5)) {
    try {
      const load = await siglip.siglipLoad();
      if (load.ok) {
        const sigScores = await siglipKindScores(file);
        const alt = decideSiglipContentKind({ scores: sigScores, ...prior });
        if (alt.kind !== OTHER_KIND.id) {
          chosen = alt;
          engine = 'siglip';
        }
      }
    } catch (err) {
      console.warn('[content] SigLIP 二次判定失败，沿用 CLIP 结论：', err?.message || err);
    }
  }
  const payload = {
    kind: chosen.kind,
    label: chosen.label,
    confidence: Number(chosen.confidence.toFixed(4)),
    margin: Number(chosen.margin.toFixed(4)),
    scores: chosen.scores,
    engine,
    faceCount: prior.faceCount,
    views: views.length,
  };
  if (id && save) {
    try {
      saveContent(id, payload);
    } catch (err) {
      console.warn('[content] 内容类型缓存写入失败：', err?.message || err);
    }
  }
  return payload;
}

/** 批量取缓存类型（搜图重排用），返回 Map<id, kind>，缺失的不会出现在 Map 里 */
export function contentKindMap(ids = []) {
  const out = new Map();
  const list = ids.map(Number).filter(Boolean);
  for (let i = 0; i < list.length; i += 400) {
    const part = list.slice(i, i + 400);
    const rows = db
      .prepare(
        `SELECT image_id, kind FROM image_content WHERE image_id IN (${part.map(() => '?').join(',')})`
      )
      .all(...part);
    for (const r of rows) out.set(r.image_id, r.kind);
  }
  return out;
}

export { CONTENT_KINDS, OTHER_KIND };
