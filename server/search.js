import sharp from 'sharp';
import { db } from './db.js';
import { computePHash, computeDHash, hammingHex, hashPopcount } from './phash.js';
import * as lib from './library.js';
import * as clip from './clip.js';
import * as instance from './lib/instance-embed.js';
import * as ai from './ai.js';
import { rgbToOklab, oklabDist, oklabChroma } from './lib/oklab.js';
import { toLabPalette, softCoverage, filterByNeutrality, isNeutralLab } from './lib/palette-match.js';
import { computeDominant } from './color.js';
import { averageUnit } from './lib/vector.js';
import { centerCropBuffer } from './lib/content-detect.js';

/* ------------------------------- 颜色工具 ------------------------------- */

/* 感知均匀颜色空间 OKLab（Björn Ottosson）：颜色距离统一在 OKLab 里算，
 * 换算实现见 ./lib/oklab.js，调色板匹配算法见 ./lib/palette-match.js。 */
const COLOR_SCAN_BATCH = 2000;

/**
 * 「调色板字符串 → OKLab 调色板」缓存。
 * 颜色筛选每次请求都要把全库 palette JSON 解析一遍再转 OKLab，
 * 而这些值只在入库/重新分析时变化。按 dominant|palette 串缓存，重复查询基本零解析。
 * 上限 2 万条（约十几 MB），超出按插入顺序淘汰最早的一条。
 */
const paletteLabCache = new Map();
const PALETTE_CACHE_MAX = 20000;

function paletteLabs(dominant, palette) {
  const key = `${dominant || ''}#${palette || ''}`;
  const hit = paletteLabCache.get(key);
  if (hit) return hit;
  const out = toLabPalette(palette, dominant);
  if (paletteLabCache.size >= PALETTE_CACHE_MAX) {
    const first = paletteLabCache.keys().next().value;
    if (first !== undefined) paletteLabCache.delete(first);
  }
  paletteLabCache.set(key, out);
  return out;
}

/**
 * 颜色打分（软直方图覆盖度，近似 EMD）：按 id 游标分批扫表，只保留分数最高的 topK 个。
 *
 * 与旧实现（取「最近的那个色块」按占比加权）的区别：这里双向算覆盖度。
 *   A→B：查询里的每个颜色，在画面里找「占比大且颜色近」的落点；
 *   B→A：画面的每块颜色能否被查询色解释。
 * 好处是「白底上一点红」不再能靠单个像素排到「整片红墙」前面 —— 后者 B→A 覆盖度高。
 *
 * 支持多色查询（colors 数组）：多个目标色各占等权，天然表达「既要这个又要那个」。
 * topK=0 时才保留全部命中（仅供离线分析用，HTTP 路径一律传 limit）。
 *
 * @param {string|string[]} hex 单个或多个 #rrggbb
 * @param {number} [tol] UI 滑块 0..160，映射到 OKLab 衰减尺度
 * @param {number} [topK]
 */
export function scoreByColor(hex, tol = 48, topK = 0) {
  const inputs = (Array.isArray(hex) ? hex : [hex]).map((h) => String(h || '').trim()).filter(Boolean);
  if (!inputs.length) throw new Error('至少需要一个颜色');
  const targets = [];
  for (const h of inputs) {
    const lab = rgbToOklab(h);
    if (!lab) throw new Error('无效的颜色值，请用 #rrggbb');
    targets.push({ hex: h, lab, chroma: oklabChroma(lab) });
  }
  const single = targets.length === 1;
  const neutralQuery = single && isNeutralLab(targets[0].lab, targets[0].chroma);
  // 多色查询没有「单一中心」，SQL 粗筛的 box 无从谈起：直接全量分批扫（仍不物化整表）
  const scale = 0.015 + (Math.max(0, Math.min(160, tol)) / 160) * 0.25;
  const cap = Math.max(0, Number(topK) || 0);
  const targetPal = targets.map((t) => ({ lab: t.lab, pop: 1 / targets.length }));

  const boxW = scale + 0.15;
  const box = [
    targets[0].lab.L - boxW,
    targets[0].lab.L + boxW,
    targets[0].lab.a - boxW,
    targets[0].lab.a + boxW,
    targets[0].lab.b - boxW,
    targets[0].lab.b + boxW,
  ];
  const stmt = single
    ? db.prepare(
        `SELECT id, dominant, palette FROM images
         WHERE (dominant <> '' OR palette <> '')
           AND (dominant_l BETWEEN ? AND ? AND dominant_a BETWEEN ? AND ? AND dominant_b BETWEEN ? AND ? OR dominant_l IS NULL)
           AND id < ? ORDER BY id DESC LIMIT ?`
      )
    : db.prepare(
        `SELECT id, dominant, palette FROM images
         WHERE (dominant <> '' OR palette <> '')
           AND id < ? ORDER BY id DESC LIMIT ?`
      );

  const scored = [];
  let cursor = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const rows = single
      ? stmt.all(box[0], box[1], box[2], box[3], box[4], box[5], cursor, COLOR_SCAN_BATCH)
      : stmt.all(cursor, COLOR_SCAN_BATCH);
    if (!rows.length) break;
    cursor = rows[rows.length - 1].id;
    for (const r of rows) {
      let cand = paletteLabs(r.dominant, r.palette);
      if (!cand.length) continue;
      // 中性/彩色隔离：灰图不该进红色查询，彩色图也不该进黑白查询
      if (single) cand = filterByNeutrality(cand, neutralQuery);
      if (!cand.length) continue;
      const { score, forward } = softCoverage(targetPal, cand, scale);
      if (score < 0.02) continue;
      // 命中色：取与画面最接近的那个查询色，供「为什么命中」展示
      let matchHex = targets[0].hex;
      let bestD = Infinity;
      for (const t of targets) {
        for (const c of cand) {
          const d = oklabDist(t.lab, c.lab);
          if (d < bestD) {
            bestD = d;
            matchHex = t.hex;
          }
        }
      }
      scored.push({ id: r.id, quality: score, d: 1 - forward, hex: matchHex });
    }
    if (cap) {
      scored.sort((a, b) => b.quality - a.quality);
      if (scored.length > cap) scored.length = cap;
    }
  }
  scored.sort((a, b) => b.quality - a.quality);
  return cap ? scored.slice(0, cap) : scored;
}

/** 颜色搜索：打分后取前 limit 个，回填完整 DTO 与命中信息 */
export function searchByColor(hex, tol = 48, limit = 120) {
  const scored = scoreByColor(hex, tol, limit);
  const ids = scored.slice(0, limit).map((s) => s.id);
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const map = new Map(
    db.prepare(`SELECT * FROM images WHERE id IN (${placeholders})`).all(...ids).map((r) => [r.id, r])
  );
  const scoreMap = new Map(scored.map((s) => [s.id, s]));
  return ids
    .map((id) => {
      const row = map.get(id);
      if (!row) return null;
      const dto = lib.toDTO(row);
      const sc = scoreMap.get(id);
      dto.matchHex = sc?.hex;
      dto.dist = sc ? Math.round(sc.d * 1000) / 1000 : undefined;
      return dto;
    })
    .filter(Boolean);
}

/**
 * 「以图取色」：从上传图里取真实主色，再走多色查询。
 *
 * 只取主色会丢掉画面特征（比如红裙子 + 蓝天的照片，主色往往是背景的白/蓝）；
 * 这里直接复用入库同一套 MMCQ 调色板（最多 8 簇 + 占比），
 * 取占比最高的 3 个互不相同颜色作为查询色 —— 与视觉上的「这张图是红+黑」一致。
 * 单色查询（画面就是纯色）仍走单色路径，保留中性/彩色隔离逻辑。
 *
 * @param {Buffer} buffer 上传图片
 * @param {{tol?:number, limit?:number}} [opts]
 */
export async function searchByPaletteImage(buffer, { tol = 48, limit = 120 } = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('无法读取上传的图片');
  const dom = await computeDominant(buffer);
  const palette = Array.isArray(dom?.palette) ? dom.palette : [];
  const colors = [];
  for (const c of palette) {
    const hex = String(typeof c === 'string' ? c : c?.h || '').toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(hex) && !colors.includes(hex)) colors.push(hex);
    if (colors.length >= 3) break;
  }
  if (!colors.length && /^#[0-9a-f]{6}$/i.test(String(dom?.dominant || ''))) colors.push(dom.dominant.toLowerCase());
  if (!colors.length) throw new Error('未能从图片中提取颜色');
  const query = colors.length === 1 ? colors[0] : colors;
  const items = searchByColor(query, tol, limit);
  return {
    hex: dom.dominant || colors[0],
    colors,
    palette,
    tolerance: tol,
    total: items.length,
    items,
  };
}

/* ------------------------------- 以图搜图（视觉搜索） ------------------------------- */

/**
 * 查询用多视图：整图 + 水平翻转 + 中心裁切。
 *
 * 为什么不是只编码整图：换机位/镜像/裁切在真实素材里非常常见，
 * 只比较整图时「同一张照片被裁过」的余弦会被构图差异拉低，排在同类异株后面。
 * 三个视图各编码一次再平均（见 lib/vector.js），对这类几何变化更稳；
 * 任一视图编码失败都不影响整体（失败视图直接跳过）。
 */
async function queryViews(buffer) {
  const views = [buffer];
  try {
    views.push(await sharp(buffer, { failOn: 'none' }).flop().jpeg({ quality: 92 }).toBuffer());
  } catch {
    /* 翻转视图失败：只用其余视图 */
  }
  try {
    const crop = await centerCropBuffer(buffer);
    if (crop) views.push(crop);
  } catch {
    /* 裁切视图失败：只用其余视图 */
  }
  return views;
}

/** 逐视图编码后合成单位向量；全部失败返回 null */
async function meanEmbed(embedFn, views) {
  const vecs = (await Promise.all(views.map((v) => embedFn(v).catch(() => null)))).filter(Boolean);
  return averageUnit(vecs);
}

/**
 * 双通道向量召回 + 覆盖度重排。
 *
 * 两条通道各补对方的盲区：
 * - DINOv2（实例级）：同一件东西换了角度/光线/背景仍然像，对它来说「两只不同的猫」区别明显；
 * - CLIP（类别级）：「一只在草地上的橘猫」的语义描述能命中，但实例区分弱。
 * 用加权融合而不是简单相加：分数先各自归一（缺失通道不参与分母），
 * 否则只有 CLIP 索引的库会被恒定压低分。
 * 最后用调色板覆盖度做一次轻量重排：同一实物换了构图，配色仍然高度一致。
 *
 * @returns {Promise<{engine:string, items:object[]}|null>} null = 不可用/无命中，交回 pHash 兜底
 */
async function vectorImageSearch(buffer, { limit = 24 } = {}) {
  const hasInstance = instance.instanceReady();
  const hasClip = clip.clipReady();
  if (!hasInstance && !hasClip) return null;

  const [views, queryPalette] = await Promise.all([queryViews(buffer), computeDominant(buffer).catch(() => null)]);
  const [instVec, clipVec] = await Promise.all([
    hasInstance ? meanEmbed((v) => instance.embedImage(v), views) : Promise.resolve(null),
    hasClip ? meanEmbed((v) => clip.embedImage(v), views) : Promise.resolve(null),
  ]);
  if (!instVec && !clipVec) return null;

  const k = Math.max(24, limit);
  const [instHits, clipHits] = await Promise.all([
    instVec
      ? instance.topSimilar(instVec, { k: k * 2, minCos: 0.35 }).catch(() => [])
      : Promise.resolve([]),
    clipVec ? clip.topSimilar(clipVec, { k: k * 2, minCos: 0.5 }).catch(() => []) : Promise.resolve([]),
  ]);
  if (!instHits.length && !clipHits.length) return null;

  const instMap = new Map(instHits.map((h) => [h.id, h.cos]));
  const clipMap = new Map(clipHits.map((h) => [h.id, h.cos]));
  const ids = [...new Set([...instMap.keys(), ...clipMap.keys()])];
  const rows = db.prepare(`SELECT * FROM images WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);

  const queryLab = queryPalette ? toLabPalette(queryPalette.palette, queryPalette.dominant) : [];
  const scored = [];
  for (const r of rows) {
    const inst = instMap.get(r.id) ?? 0;
    const cl = clipMap.get(r.id) ?? 0;
    let color = 0;
    if (queryLab.length) {
      const cand = toLabPalette(r.palette, r.dominant);
      if (cand.length) color = softCoverage(queryLab, cand, 0.14).score;
    }
    let num = 0;
    let den = 0;
    if (instMap.has(r.id)) {
      num += 0.6 * Math.max(0, inst);
      den += 0.6;
    }
    if (clipMap.has(r.id)) {
      num += 0.3 * Math.max(0, cl);
      den += 0.3;
    }
    if (queryLab.length) {
      num += 0.1 * color;
      den += 0.1;
    }
    scored.push({ row: r, score: den ? num / den : 0, inst, clip: cl, color });
  }
  scored.sort((a, b) => b.score - a.score);

  const engine = instHits.length && clipHits.length ? 'dinov2+clip' : instHits.length ? 'dinov2' : 'clip';
  return {
    engine,
    items: scored.slice(0, limit).map((s) => ({
      ...lib.toDTO(s.row),
      cos: Number(s.score.toFixed(4)),
      vectorScore: Number(s.score.toFixed(4)),
      instanceCos: Number(s.inst.toFixed(4)),
      clipCos: Number(s.clip.toFixed(4)),
      colorScore: Number(s.color.toFixed(3)),
    })),
  };
}

/**
 * 以图搜图：计算上传图的 pHash，找出感知哈希最接近的图（近邻 = 同一张/相似构图）。
 * maxHamming 越大越宽松（0=完全相同，10 左右=高度相似）。
 *
 * 误匹配治理（参考 PhotoPrism / image-match 的本地做法）：
 * 1. 纯色、近黑的图 pHash 会退化（几乎全 0 或全 1），彼此汉明距离很近却毫不相干——
 *    查询图或候选图哈希信息量过低时，只接受「几乎完全相同」的距离；
 * 2. 对 pHash 粗筛出的候选，重读文件再算一次 dHash（梯度哈希）做第二重校验，
 *    两个哈希都接近才算命中，避免暗色图撞 pHash 带出的无关结果。
 */
export async function searchByImageBuffer(buffer, { limit = 24, maxHamming = 10 } = {}) {
  // 第一优先：双通道向量召回（DINOv2 实例级 + CLIP 类别级 + 调色板覆盖度重排）。
  // 两个模型都不可用或都没命中时才退回 pHash —— 哈希只看低频结构，
  // 裁剪/旋转/加滤镜就面目全非，只配做最后的兜底。
  const dual = await vectorImageSearch(buffer, { limit });
  if (dual) return dual;

  const phash = await computePHash(buffer);
  if (!phash) throw new Error('无法读取图片');
  const dhash = await computeDHash(buffer);
  // 查询图信息量过低（纯色/纯黑屏截图等）时，pHash 距离不可信
  const weakQuery = hashPopcount(phash) <= 6 || hashPopcount(phash) >= 58;

  // 走内存分桶索引取候选，不再把全表（含大文本列）读进内存逐个比
  const near = lib.findSimilarByPhash(phash, maxHamming, Math.max(240, limit * 8));
  const scored = [];
  if (near.length) {
    const byId = new Map();
    for (let i = 0; i < near.length; i += 400) {
      const ids = near.slice(i, i + 400).map((n) => n.id);
      const rows = db
        .prepare(`SELECT * FROM images WHERE id IN (${ids.map(() => '?').join(',')})`)
        .all(...ids);
      for (const r of rows) byId.set(r.id, r);
    }
    for (const n of near) {
      const r = byId.get(n.id);
      if (!r) continue;
      // 候选图自身哈希退化，且不是几乎完全相同 → 大概率是暗色图撞哈希，直接丢弃
      if (!weakQuery && (hashPopcount(r.phash) <= 6 || hashPopcount(r.phash) >= 58) && n.dist > 2) continue;
      scored.push({ row: r, dist: n.dist });
    }
    scored.sort((a, b) => a.dist - b.dist);
  }

  // 第二重校验：只对头部候选重算 dHash（读原图，本地库里几十张的开销可以接受）
  const dhashLimit = Math.max(12, maxHamming + 2);
  const verified = [];
  const candidates = scored.slice(0, Math.max(limit, 24));
  for (const c of candidates) {
    if (dhash && !weakQuery) {
      try {
        const dh = await computeDHash(c.row.thumb || c.row.abs_path);
        if (dh && hammingHex(dhash, dh) > dhashLimit) continue; // pHash 近但 dHash 远 → 无关图
      } catch {
        /* 文件读不到就不拦（缩略图会显示文件缺失） */
      }
    }
    verified.push(c);
  }

  return {
    engine: 'phash',
    items: verified.slice(0, limit).map((s) => ({ ...lib.toDTO(s.row), hamming: s.dist })),
  };
}

export async function searchByImageDataUrl(dataUrl, opts = {}) {
  const m = String(dataUrl || '').match(/^data:image\/[a-zA-Z+]+;base64,(.+)$/);
  if (!m) throw new Error('需要 base64 图片（data:image/...;base64,...）');
  const buffer = Buffer.from(m[1], 'base64');
  return searchByImageBuffer(buffer, opts);
}

/* ------------------------------- 自然语言搜图（本地 CLIP） ------------------------------- */

/**
 * 本地语义检索：一句话 → CLIP 文本塔 512 维 → 与已建索引的图像向量比余弦。
 *
 * 和下面的 aiSearch 是两回事，别混：
 *  - 这里是真的跨模态召回，能搜「暖色调的日落海边」这种库里的标签根本没写过的描述；
 *  - aiSearch 是 LLM 抽词 + LIKE，标题/标签/描述里没有那个词就搜不到。
 *
 * 模型没就绪、文本塔加载失败、或者库里一张向量都没有时，退回 aiSearch，
 * 并把 degraded/reason 如实带出去（前端不能把关键词结果标成语义搜索）。
 */
export async function semanticSearch(query, { limit = 60, minCos = 0.18 } = {}) {
  const q = String(query || '').trim();
  if (!q) return { items: [], engine: 'keyword', degraded: false, reason: '查询为空', keywords: [] };

  let reason;
  // 文本塔是独立懒加载的：首次要下 ~85MB（已缓存约 10 秒）。绝不能把请求挂在那里等，
  // 先把加载点着，给 4 秒窗口；没就绪就回 loading，前端隔几秒自动重试。
  if (!clip.textEncoderReady()) {
    const loading = clip.textEncoderLoad();
    loading.catch(() => {});
    await Promise.race([
      loading.then(() => true).catch(() => true),
      new Promise((r) => setTimeout(() => r(false), 4000)),
    ]);
  }

  if (clip.textEncoderReady()) {
    try {
      const vec = await clip.embedText(q);
      const hits = await clip.topSimilar(vec, { k: limit, minCos });
      const indexed = clip.embeddingCount();
      const total = db.prepare('SELECT COUNT(*) AS c FROM images').get().c;
      if (hits.length) {
        const byId = new Map(hits.map((h) => [h.id, h.cos]));
        const rows = db
          .prepare(`SELECT * FROM images WHERE id IN (${hits.map(() => '?').join(',')})`)
          .all(...hits.map((h) => h.id));
        const sorted = rows.sort((a, b) => byId.get(b.id) - byId.get(a.id));
        return {
          engine: 'clip',
          items: sorted.map((r) => ({ ...lib.toDTO(r), cos: +byId.get(r.id).toFixed(4) })),
          keywords: [],
          degraded: false,
          reason: '',
          covered: { indexed, total },
        };
      }
      // 模型可用但没命中：**不要**退回关键词。语义模式下用户描述的画面本来就可能
      // 一个字都不在标题/标签里，退回 LIKE 只会给一堆看似相关的噪音。
      return {
        engine: 'clip',
        items: [],
        keywords: [],
        degraded: false,
        reason: '',
        covered: { indexed, total },
      };
    } catch (err) {
      reason = `语义检索失败：${String(err?.message || err).slice(0, 160)}`;
    }
  } else {
    // 4 秒还没好：没报错就是还在下载/加载 —— 回「加载中」，后台继续，前端几秒后自动重试
    const loadError = clip.textEncoderError();
    if (!loadError) {
      return {
        items: [],
        engine: 'loading',
        keywords: [],
        degraded: false,
        reason: '文本模型首次加载中（约 85MB），几秒后自动重试',
      };
    }
    reason = `文本模型加载失败：${String(loadError).slice(0, 160)}`;
  }

  // 降级：LLM 抽词 / 关键词。engine 保持 keyword，degraded 明确为 true
  const fallback = await aiSearch(q, { limit });
  return { ...fallback, degraded: true, reason: reason || fallback.reason };
}

/* ------------------------------- 混合检索（关键词 + 向量） ------------------------------- */

/**
 * RRF（Reciprocal Rank Fusion）融合两路排名。
 *
 * 为什么不用「分数相加」：FTS 的 bm25 分和余弦相似度量纲完全不同，直接相加是玄学；
 * RRF 只看名次，天然免疫量纲，也是搜索引擎里最稳的默认融合方式。
 * k=60 是 Cormack 等人给出的经验值：名次差在前几位时区分度足够，又不至于把
 * 两路的长尾压死。
 */
export function rrfFuse(listA = [], listB = [], { k = 60, weightB = 1 } = {}) {
  const score = new Map();
  const from = new Map();
  const add = (ids, w, tag) => {
    ids.forEach((id, i) => {
      score.set(id, (score.get(id) || 0) + w / (k + i + 1));
      if (!from.has(id)) from.set(id, []);
      from.get(id).push(tag);
    });
  };
  add(listA, 1, 'keyword');
  add(listB, weightB, 'clip');
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id, s]) => ({ id, score: s, sources: from.get(id) }));
}

/**
 * 混合检索：关键词（标题/标签/描述）与 CLIP 语义两路各取 top-N，再用 RRF 融合。
 *
 * 两路各有盲区：关键词搜不到「描述性说法」，向量搜不到「专有代号/文件名」。
 * 融合的意义不是「更聪明的排序」，而是让两类查询都能出结果，并且如实告诉用户
 * 每条是怎么命中的（sources）。
 */
export async function hybridSearch(query, { limit = 60, vectorWeight = 1 } = {}) {
  const q = String(query || '').trim();
  if (!q) return { items: [], engine: 'keyword', keywords: [], degraded: false, reason: '', sources: {} };

  // 关键词侧：走既有筛选 SQL（含 tag:/color: 等前缀语法）
  let kwIds = [];
  try {
    const kw = lib.listImages({ q, pageSize: Math.min(120, Math.max(limit, 24)) });
    kwIds = (kw.items || []).map((it) => it.id);
  } catch (err) {
    console.warn('[search] 混合检索的关键词侧失败', err?.message || err);
  }

  // 向量侧：沿用语义检索的加载等待与降级策略
  let vecIds = [];
  let vecReason = '';
  let covered = null;
  if (clip.textEncoderReady() || clip.embeddingCount() > 0) {
    try {
      if (!clip.textEncoderReady()) {
        const loading = clip.textEncoderLoad();
        loading.catch(() => {});
        await Promise.race([
          loading.then(() => true).catch(() => true),
          new Promise((r) => setTimeout(() => r(false), 4000)),
        ]);
      }
      if (clip.textEncoderReady()) {
        const vec = await clip.embedText(q);
        const hits = await clip.topSimilar(vec, { k: limit, minCos: 0.15 });
        vecIds = hits.map((h) => h.id);
        covered = { indexed: clip.embeddingCount(), total: db.prepare('SELECT COUNT(*) AS c FROM images').get().c };
      } else {
        vecReason = clip.textEncoderError() ? '文本模型加载失败' : '文本模型加载中';
      }
    } catch (err) {
      vecReason = `语义侧失败：${String(err?.message || err).slice(0, 120)}`;
    }
  } else {
    vecReason = '向量索引为空（先在设置里建立 CLIP 索引）';
  }

  const fused = rrfFuse(kwIds, vecIds, { weightB: vectorWeight }).slice(0, limit);
  if (!fused.length) {
    return {
      items: [],
      total: 0,
      engine: vecIds.length || kwIds.length ? 'hybrid' : 'keyword',
      keywords: [],
      degraded: false,
      reason: '',
      sources: {},
    };
  }
  const byId = new Map(fused.map((f, i) => [f.id, { ...f, rank: i }]));
  const rows = db
    .prepare(`SELECT * FROM images WHERE id IN (${fused.map(() => '?').join(',')})`)
    .all(...fused.map((f) => f.id));
  rows.sort((a, b) => byId.get(a.id).rank - byId.get(b.id).rank);
  const sources = {};
  for (const f of fused) sources[f.id] = f.sources;
  return {
    items: rows.map((r) => ({ ...lib.toDTO(r), sources: byId.get(r.id).sources })),
    total: rows.length,
    engine: 'hybrid',
    keywords: [],
    degraded: !vecIds.length,
    reason: vecIds.length ? '' : vecReason,
    covered,
    sources,
  };
}

/* ------------------------------- AI 语义 / 视觉搜索 ------------------------------- */

/**
 * AI 语义搜索：把自然语言交给 LLM，转成「结构化过滤条件 + 关键词」，再在本地库检索。
 * 复用现有 OpenAI 兼容 AI（无需 embedding）。
 *
 * 注意：这里**没有** embedding/向量召回，本质是「LLM 抽词 + LIKE」。所以必须把
 * engine/degraded 一起返回：未配置 AI 或解析失败时结果只是整句关键词匹配，
 * 页面上不能再标成「AI 语义搜索」。
 */
export async function aiSearch(query, { limit = 60 } = {}) {
  const q = String(query || '').trim();
  if (!q) return { items: [], engine: 'keyword', degraded: false, reason: '', keywords: [] };

  const configured = ai.aiStatus().ready;
  let filters = {};
  let keywords = [];
  let reason = '';

  if (configured) {
    try {
      const parsed = await ai.chatJson(
        [
          {
            role: 'system',
            content:
              '你是图库检索助手。用户用自然语言描述想要的图片，请输出严格 JSON：' +
              '{"filters":{"favorite":"yes"|"no"|null,"minRating":0,"orientation":"landscape"|"portrait"|"square"|null,' +
              '"source":null,"minWidth":0,"minScore":0,"tagsInclude":[]},"keywords":["用于匹配画面内容/场景/人物的词，如 山、演唱会、舞台、微笑、红色"]}。' +
              '只输出 JSON，不要解释。',
          },
          { role: 'user', content: q },
        ],
        { temperature: 0.1, timeout: 8000 }
      );
      filters = parsed?.filters || {};
      keywords = Array.isArray(parsed?.keywords) ? parsed.keywords.filter(Boolean) : [];
      if (!keywords.length) reason = 'AI 没有抽出可用关键词';
    } catch (err) {
      reason = String(err?.message || err).slice(0, 200);
    }
  } else {
    reason = '未配置 AI，直接按关键词匹配';
  }

  const engine = keywords.length && !reason ? 'llm' : 'keyword';
  // 只有「配了 AI 却没解析成功」才算降级；本来就没配属于正常的关键词模式
  const degraded = configured && engine !== 'llm';
  // 没有可用关键词时，用整句做关键词
  if (!keywords.length) keywords = [q];

  return { items: runStructuredSearch(filters, keywords, limit), engine, degraded, reason, keywords, filters };
}

/** 结构化条件 + 关键词混合检索（本地 SQL，零额外依赖） */
export function runStructuredSearch(filters = {}, keywords = [], limit = 60) {
  const where = [];
  const params = [];

  const fav = filters?.favorite;
  if (fav === 'yes') where.push('favorite = 1');
  else if (fav === 'no') where.push('favorite = 0');

  if (filters?.minRating > 0) {
    where.push('rating >= ?');
    params.push(Number(filters.minRating));
  }
  if (filters?.minScore > 0) {
    where.push('score >= ?');
    params.push(Number(filters.minScore));
  }
  if (filters?.minWidth > 0) {
    where.push('MAX(width, height) >= ?');
    params.push(Number(filters.minWidth));
  }
  const ori = filters?.orientation;
  if (ori === 'landscape') where.push('width > height * 1.15');
  else if (ori === 'portrait') where.push('height > width * 1.15');
  else if (ori === 'square') where.push('ABS(width - height) <= width * 0.15');

  const src = filters?.source;
  if (typeof src === 'string' && src) {
    where.push('source = ?');
    params.push(src);
  }

  const inc = Array.isArray(filters?.tagsInclude) ? filters.tagsInclude.filter(Boolean) : [];
  for (const t of inc) {
    // 标签倒排表（item_tags，触发器自动同步）：主键索引精确命中，替代此前的
    // (','||tags||',') LIKE '%,tag,%' 全表扫描；语义一致（完整标签匹配）
    where.push('id IN (SELECT image_id FROM item_tags WHERE tag = ?)');
    params.push(String(t).trim());
  }

  // 关键词：匹配标题 / 标签 / 采集词 / 备注 / AI 看图描述
  const kwList = (keywords || []).map((k) => String(k).trim()).filter(Boolean);
  if (kwList.length) {
    const like = kwList
      .map(() => '(title LIKE ? OR tags LIKE ? OR keyword LIKE ? OR note LIKE ? OR id IN (SELECT image_id FROM ai_desc WHERE description LIKE ?))')
      .join(' AND ');
    for (const k of kwList) {
      const p = `%${k}%`;
      params.push(p, p, p, p, p);
    }
    where.push(`(${like})`);
  }

  const sql = `SELECT * FROM images ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY score DESC, created_at DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...params, limit);
  return rows.map(lib.toDTO);
}
