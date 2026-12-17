// @ts-check
/**
 * 离线 AI 多维打分（连拍选片）：清晰度 / 曝光 / 构图 / 表情 → 综合分 + 推荐（绿标）。
 *
 * 为什么这样设计：
 * - **断网可跑、零额外权重**：全部用 sharp 解码后的像素统计 + 库里已有的人脸质量
 *   （face-quality.js 的 quality 列），不引入新模型、不下载权重、不调在线接口。
 *   维度取舍参考开源选片工具：Aftershoot / Oculi 用清晰度+闭眼+表情，
 *   PhotoPrism / Immich 用拉普拉斯清晰度与曝光直方图，NIMA / BRISQUE 用无参考质量分。
 * - **分数是 0~100 的相对分**：同一库内可直接排序、比大小；不同相机不保证绝对可比。
 * - 表情维度：画面里有人脸时取库里已有的人脸质量（清晰度×正面度×尺寸）折算；
 *   无人脸时记 -1，综合分在其余维度上重新归一化权重，不拿「无脸」当差评。
 * - 推荐（绿标）门槛：综合 ≥ 70 且 清晰度 ≥ 45、曝光 ≥ 40 —— 宁可少标，不把糊片/过曝标成推荐。
 */
import sharp from 'sharp';
import { db } from '../db.js';

const ANALYZE_SIZE = 384;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const clamp01 = (v) => clamp(Number.isFinite(v) ? v : 0, 0, 1);

/** 画面能量按梯度幅值加权的质心（0..1）与四象限能量 */
function compositionFromGray(gray, w, h) {
  let total = 0;
  let sx = 0;
  let sy = 0;
  const quad = [0, 0, 0, 0];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = gray[i + 1] - gray[i - 1];
      const gy = gray[i + w] - gray[i - w];
      const e = Math.abs(gx) + Math.abs(gy);
      if (e === 0) continue;
      total += e;
      sx += e * x;
      sy += e * y;
      quad[(y < h / 2 ? 0 : 2) + (x < w / 2 ? 0 : 1)] += e;
    }
  }
  if (total <= 0) return { thirds: 50, balance: 50 };
  const cx = sx / total / (w - 1);
  const cy = sy / total / (h - 1);
  // 主体落在三分点或正中最「稳」；越靠边扣得越多（0.38 ≈ 半条对角线）
  const anchors = [
    [1 / 3, 1 / 3],
    [2 / 3, 1 / 3],
    [1 / 3, 2 / 3],
    [2 / 3, 2 / 3],
    [0.5, 0.5],
  ];
  let best = Infinity;
  for (const [ax, ay] of anchors) best = Math.min(best, Math.hypot(cx - ax, cy - ay));
  const thirds = 100 * clamp01(1 - best / 0.38);
  const maxQ = Math.max(...quad);
  const minQ = Math.min(...quad);
  const balance = 100 * clamp01(1 - (maxQ - minQ) / (maxQ + minQ + 1e-6));
  return { thirds, balance };
}

/**
 * 纯函数：从灰度像素算四维分（便于单测，不碰磁盘与数据库）。
 * @param {{gray: Uint8Array|Buffer, w:number, h:number, expression?: number}} input
 */
export function computeScores({ gray, w, h, expression = -1 }) {
  const n = w * h;
  // 清晰度：拉普拉斯方差（与 quality.js 同口径），对数映射到 0~100
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const lap = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  const meanLap = count ? sum / count : 0;
  const lapVar = count ? Math.max(0, sumSq / count - meanLap * meanLap) : 0;
  const sharpness = 100 * clamp01(Math.log(Math.max(lapVar, 1) / 20) / Math.log(2000 / 20));

  // 曝光：亮度均值离 128 越远越差 + 死白/死黑像素占比惩罚
  let lum = 0;
  let clipHi = 0;
  let clipLo = 0;
  for (let i = 0; i < n; i++) {
    const v = gray[i];
    lum += v;
    if (v >= 250) clipHi++;
    if (v <= 5) clipLo++;
  }
  const mean = n ? lum / n : 128;
  const hiRatio = n ? clipHi / n : 0;
  const loRatio = n ? clipLo / n : 0;
  const brightness = 100 - (Math.abs(mean - 128) / 128) * 55;
  const exposure = clamp(brightness - Math.min(1, hiRatio / 0.25) * 60 - Math.min(1, loRatio / 0.25) * 60, 0, 100);

  // 构图：主体能量质心贴近三分/中心 + 四象限均衡
  const comp = compositionFromGray(gray, w, h);
  const composition = 0.7 * comp.thirds + 0.3 * comp.balance;

  // 表情：来自离线表情模型（faces.expression，0~100 自然好看分）；未跑表情模型时 -1，不拿人脸清晰度顶替
  const ex = Number(expression);
  const expressionScore = Number.isFinite(ex) && ex >= 0 ? Math.min(100, ex) : -1;

  // 综合分：有表情时 4 维加权；无脸时其余 3 维按原比例归一化
  let overall;
  if (expressionScore >= 0) {
    overall = 0.35 * sharpness + 0.25 * exposure + 0.25 * composition + 0.15 * expressionScore;
  } else {
    overall = (0.35 * sharpness + 0.25 * exposure + 0.25 * composition) / 0.85;
  }

  const reasons = [];
  if (sharpness < 45) reasons.push('清晰度偏低');
  if (exposure < 40) reasons.push(hiRatio > loRatio ? '过曝' : '欠曝');
  if (composition < 45) reasons.push('构图偏边');
  const recommend = overall >= 70 && sharpness >= 45 && exposure >= 40;

  const r1 = (v) => Math.round(v * 10) / 10;
  return {
    sharpness: r1(sharpness),
    exposure: r1(exposure),
    composition: r1(composition),
    expression: expressionScore >= 0 ? r1(expressionScore) : -1,
    overall: r1(overall),
    recommend,
    detail: reasons.join('、'),
  };
}

/** 一张图的表情分（faces.expression；未运行表情模型或没脸返回 -1） */
function expressionOf(imageId) {
  try {
    const row = db
      .prepare('SELECT MAX(expression) AS e FROM faces WHERE image_id = ? AND expression >= 0 AND hidden = 0')
      .get(imageId);
    return row && row.e !== null && row.e !== undefined ? Number(row.e) : -1;
  } catch {
    return -1;
  }
}

/** 读图 → 缩到分析尺寸 → 纯灰度 → 算分，写 image_scores。返回分数对象或 null */
export async function scoreImage(imageId, absPath) {
  try {
    const { data, info } = await sharp(absPath, { failOn: 'none' })
      .greyscale()
      .resize(ANALYZE_SIZE, ANALYZE_SIZE, { fit: 'inside' })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const s = computeScores({ gray: data, w: info.width, h: info.height, expression: expressionOf(imageId) });
    db.prepare(
      `INSERT INTO image_scores(image_id, sharpness, exposure, composition, expression, overall, recommend, detail, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(image_id) DO UPDATE SET
         sharpness=excluded.sharpness, exposure=excluded.exposure, composition=excluded.composition,
         expression=excluded.expression, overall=excluded.overall, recommend=excluded.recommend,
         detail=excluded.detail, created_at=excluded.created_at`
    ).run(
      imageId,
      s.sharpness,
      s.exposure,
      s.composition,
      s.expression,
      s.overall,
      s.recommend ? 1 : 0,
      s.detail,
      new Date().toISOString()
    );
    return s;
  } catch {
    return null;
  }
}

/** 批量打分：给 ids 或「尚未打分的图」打分（每次最多 limit 张）。 */
export async function scoreBatch({ ids = null, limit = 60 } = {}) {
  const lim = Math.max(1, Math.min(500, Number(limit) || 60));
  let rows;
  if (Array.isArray(ids) && ids.length) {
    const list = ids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!list.length) return { ok: true, done: 0, remain: 0, skipped: 0 };
    rows = db
      .prepare(`SELECT id, abs_path FROM images WHERE id IN (${list.map(() => '?').join(',')}) LIMIT ?`)
      .all(...list, lim);
  } else {
    rows = db
      .prepare(
        `SELECT i.id, i.abs_path FROM images i
          LEFT JOIN image_scores s ON s.image_id = i.id
         WHERE s.image_id IS NULL AND i.media_kind = 'image'
         ORDER BY i.id DESC LIMIT ?`
      )
      .all(lim);
  }
  let done = 0;
  let skipped = 0;
  for (const r of rows) {
    const s = await scoreImage(r.id, r.abs_path);
    if (s) done++;
    else skipped++;
  }
  const remain =
    Array.isArray(ids) && ids.length
      ? 0
      : Number(
          db
            .prepare(
              `SELECT COUNT(*) AS c FROM images i LEFT JOIN image_scores s ON s.image_id = i.id
                WHERE s.image_id IS NULL AND i.media_kind = 'image'`
            )
            .get()?.c || 0
        );
  return { ok: true, done, remain, skipped };
}

export function scoreStats() {
  const total = Number(db.prepare("SELECT COUNT(*) AS c FROM images WHERE media_kind = 'image'").get()?.c || 0);
  const scored = Number(db.prepare('SELECT COUNT(*) AS c FROM image_scores').get()?.c || 0);
  const recommend = Number(db.prepare('SELECT COUNT(*) AS c FROM image_scores WHERE recommend = 1').get()?.c || 0);
  return { total, scored, recommend, unscored: Math.max(0, total - scored) };
}

/** 给一页列表项挂上打分（列表/时间线用；一次 IN 查询，不逐行查） */
export function attachPickInfo(items) {
  if (!items || !items.length) return items;
  const ids = items.map((it) => Number(it.id)).filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) return items;
  let rows;
  try {
    rows = db
      .prepare(
        `SELECT image_id, sharpness, exposure, composition, expression, overall, recommend, detail
           FROM image_scores WHERE image_id IN (${ids.map(() => '?').join(',')})`
      )
      .all(...ids);
  } catch {
    rows = [];
  }
  const byId = new Map(rows.map((r) => [Number(r.image_id), r]));
  for (const it of items) {
    const r = byId.get(Number(it.id));
    it.pick = r
      ? {
          sharpness: r.sharpness,
          exposure: r.exposure,
          composition: r.composition,
          expression: r.expression,
          overall: r.overall,
          recommend: r.recommend === 1,
          detail: r.detail || '',
        }
      : null;
  }
  return items;
}

/** 原图内容变化（编辑/增强/旋转）后分数作废，下次批量打分重算 */
export function invalidateScores(imageId) {
  try {
    db.prepare('DELETE FROM image_scores WHERE image_id = ?').run(imageId);
  } catch {
    /* 旧库/表未建时忽略 */
  }
}