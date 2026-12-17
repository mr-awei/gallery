// @ts-check
/**
 * 相似文件夹智能合并（#4）——只出「建议候选」，永不自动合并。
 *
 * 判定思路（纯本地、零额外模型）：
 * - 主信号：两个文件夹里图片 pHash 的重合率 —— 拿张数少的那个夹逐张去另一夹里找近似图
 *   （汉明距离 ≤ maxDistance，默认 10，与整理页相似分组同口径），命中的张数 / 少夹张数 = ratio。
 *   典型场景：同一批照片导了两次、备份夹、「精选」派生夹。
 * - 副信号：文件夹名归一化后相同（去空格/符号/副本(1) 等）且内容有部分重合，或两夹图片数为 0 但同名。
 * - 返回带相似度、两边张数、两边封面 id，前端画成建议卡片，用户逐项点「合并」才调 mergeFolders。
 */
import { db } from '../db.js';
import { hammingHex } from '../phash.js';

const DEFAULT_MAX_DIST = 10;
const DEFAULT_THRESHOLD = 0.5;

/** 文件夹名归一化：小写、去空白与常见括号/副本后缀 */
export function normalizeFolderName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[（(]\s*\d+\s*[）)]/g, '')
    .replace(/(副本|copy)/g, '')
    .replace(/[\s_\-·.]+/g, '')
    .trim();
}

const round2 = (v) => Math.round(v * 100) / 100;

/**
 * 找相似文件夹对（候选建议，不写库）。
 * @param {{threshold?:number, maxDistance?:number, limit?:number}} [opts]
 */
export function findSimilarFolders(opts = {}) {
  const threshold = Number(opts.threshold) > 0 ? Number(opts.threshold) : DEFAULT_THRESHOLD;
  const maxDistance = Number.isFinite(Number(opts.maxDistance)) ? Math.max(0, Number(opts.maxDistance)) : DEFAULT_MAX_DIST;
  const limit = Math.max(1, Math.min(100, Number(opts.limit) || 20));

  // 加锁（隐私空间）的夹不参与，免得把私密夹名/内容泄漏到建议里
  const folders = db.prepare('SELECT id, name, path, cover_image_id FROM folders WHERE lock_hash = \'\' ORDER BY id').all();
  const countBy = new Map(
    db
      .prepare('SELECT folder_id AS fid, COUNT(*) AS c FROM image_folders GROUP BY folder_id')
      .all()
      .map((r) => [Number(r.fid), Number(r.c)])
  );
  const known = new Set(folders.map((f) => Number(f.id)));
  const sig = new Map(); // fid -> phash[]
  const firstImg = new Map(); // fid -> 任一 image_id（无封面时兜底）
  const cover = new Map(); // fid -> cover_image_id | null
  for (const f of folders) cover.set(Number(f.id), f.cover_image_id == null ? null : Number(f.cover_image_id));
  const phashRows = db
    .prepare(
      `SELECT mf.folder_id AS fid, i.id AS image_id, i.phash AS phash
         FROM image_folders mf JOIN images i ON i.id = mf.image_id
        WHERE i.phash IS NOT NULL AND i.phash != ''`
    )
    .all();
  for (const r of phashRows) {
    const fid = Number(r.fid);
    if (!known.has(fid)) continue;
    if (!sig.has(fid)) sig.set(fid, []);
    sig.get(fid).push(r.phash);
    if (!firstImg.has(fid)) firstImg.set(fid, Number(r.image_id));
  }

  const list = folders.filter((f) => (countBy.get(Number(f.id)) || 0) > 0);
  const candidates = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const A = list[i];
      const B = list[j];
      const aId = Number(A.id);
      const bId = Number(B.id);
      // 父子夹不算相似（合并会被 mergeFolders 拒绝）
      if (String(A.path).startsWith(B.path) || String(B.path).startsWith(A.path)) continue;
      const aCount = countBy.get(aId) || 0;
      const bCount = countBy.get(bId) || 0;
      const aSig = sig.get(aId) || [];
      const bSig = sig.get(bId) || [];
      const nameMatch = normalizeFolderName(A.name) !== '' && normalizeFolderName(A.name) === normalizeFolderName(B.name);

      let ratio = 0;
      let shared = 0;
      if (aSig.length && bSig.length) {
        const small = aSig.length <= bSig.length ? aSig : bSig;
        const big = small === aSig ? bSig : aSig;
        for (const h of small) {
          for (const g of big) {
            if (hammingHex(h, g) <= maxDistance) {
              shared++;
              break;
            }
          }
        }
        ratio = shared / small.length;
      }

      // 候选门槛：pHash 重合率达标；或同名且至少有 1/3 重合（去重/改名副本）；
      // 或两边完全没 pHash（尚未补算）但同名——只有名字证据，标注 reason=name 由用户判断
      const byPhash = ratio >= threshold;
      const byNamePlus = nameMatch && (ratio >= 0.34 || (aSig.length === 0 && bSig.length === 0));
      if (!byPhash && !byNamePlus) continue;

      const score = Math.min(1, ratio + (nameMatch ? 0.15 : 0));
      const aCover = cover.get(aId) ?? firstImg.get(aId) ?? null;
      const bCover = cover.get(bId) ?? firstImg.get(bId) ?? null;
      candidates.push({
        aId,
        bId,
        aName: String(A.name),
        bName: String(B.name),
        aCount,
        bCount,
        aCover,
        bCover,
        score: round2(score),
        ratio: round2(ratio),
        shared,
        nameMatch,
        reason: byPhash ? 'phash' : 'name',
        /** 建议目标：张数多的夹（持平时保留 id 小的老夹） */
        suggestedTarget: bCount > aCount || (bCount === aCount && bId < aId) ? bId : aId,
      });
    }
  }
  candidates.sort((x, y) => y.score - x.score || Math.min(y.aCount, y.bCount) - Math.min(x.aCount, x.bCount));
  return candidates.slice(0, limit);
}