// @ts-check
/**
 * RAW + JPEG 自动配对，以及相似清理时的「跨格式保护」。
 *
 * 背景：相机 RAW+JPEG 双格式拍摄会在库里留下同一张底片的两份文件。
 * - 配对：同目录 + 同基名（DSC0001.ARW / DSC0001.JPG）即一对，落成现有堆叠
 *   （stacks），JPEG 当组主（预览快），RAW 作为成员永远跟着走。
 * - 保护：相似/重复清理只该清「同一张照片的冗余副本」，RAW 是原始底片，
 *   只要它还有 JPEG 配对在库里，清理时一律跳过，绝不进回收站。
 *
 * 内容校验：同名不等于同图（连拍撞名、手动改名都常见）。双方都有 pHash 时
 * 距离 > 16 直接判为「不是一对」；缺 pHash 才退回纯文件名规则（宁缺勿滥的
 * 反面是宁可不配，也不错配 —— 所以只在同目录同基名时才放行）。
 */
import path from 'node:path';
import { db } from '../db.js';
import { hammingHex } from '../phash.js';
import { createStack, setStackPrimary } from './stacks.js';
import { RAW_EXTS as RAW_LIST } from './media-kind.js';

/** 常见相机 RAW 扩展名（含 DNG）；统一取自 media-kind.js，不另维护一份 */
export const RAW_EXTS = new Set(RAW_LIST.map((e) => `.${e}`));

export function isRawPath(p) {
  return RAW_EXTS.has(path.extname(String(p || '')).toLowerCase());
}

const JPEG_EXTS = new Set(['.jpg', '.jpeg']);

/** 目录 + 基名（小写）作为配对键 */
function pairKey(p) {
  const ext = path.extname(p);
  return `${path.dirname(p).toLowerCase()}::${path.basename(p, ext).toLowerCase()}`;
}

/**
 * 找出库里所有 RAW↔JPEG 配对。
 * 返回 [{ rawId, jpegId, stacked }]；stacked 表示两张已在同一堆叠里。
 */
export function findRawPairs() {
  const rows = db.prepare('SELECT id, abs_path, phash, stack_id FROM images').all();
  const buckets = new Map();
  for (const r of rows) {
    const p = r.abs_path || '';
    if (!p) continue;
    const key = pairKey(p);
    if (!buckets.has(key)) buckets.set(key, { raws: [], jpegs: [] });
    const b = buckets.get(key);
    if (isRawPath(p)) b.raws.push(r);
    else if (JPEG_EXTS.has(path.extname(p).toLowerCase())) b.jpegs.push(r);
  }
  const pairs = [];
  for (const { raws, jpegs } of buckets.values()) {
    if (!raws.length || !jpegs.length) continue;
    for (const raw of raws) {
      // 有 pHash 时挑内容最接近的一张 JPEG；距离过远说明只是撞名，跳过
      let best = null;
      let bestDist = Infinity;
      for (const jpg of jpegs) {
        if (raw.phash && jpg.phash) {
          const d = hammingHex(raw.phash, jpg.phash);
          if (d > 16) continue;
          if (d < bestDist) {
            bestDist = d;
            best = jpg;
          }
        } else if (!best) {
          best = jpg;
        }
      }
      if (!best) continue;
      const rawStack = Number(raw.stack_id) || 0;
      const jpgStack = Number(best.stack_id) || 0;
      pairs.push({
        rawId: Number(raw.id),
        jpegId: Number(best.id),
        stacked: rawStack > 0 && rawStack === jpgStack,
        free: rawStack === 0 && jpgStack === 0,
      });
    }
  }
  return pairs;
}

/**
 * 一键配对：把「双方都还没堆叠」的 RAW+JPEG 合成堆叠，JPEG 设为组主。
 * apply=false 时只预演（返回数量，不写库）。已在堆叠里的不动 —— 用户手工
 * 组织的堆叠优先级高于自动规则。
 */
export function autoPairRaw({ apply = false } = {}) {
  const pairs = findRawPairs();
  const candidates = pairs.filter((p) => p.free);
  let applied = 0;
  const failures = [];
  if (apply) {
    for (const p of candidates) {
      try {
        createStack([p.jpegId, p.rawId]);
        setStackPrimary(p.jpegId, p.jpegId);
        applied++;
      } catch (e) {
        failures.push({ rawId: p.rawId, jpegId: p.jpegId, error: String(e?.message || e) });
      }
    }
  }
  return {
    ok: failures.length === 0,
    total: pairs.length,
    alreadyStacked: pairs.filter((p) => p.stacked).length,
    candidates: candidates.length,
    applied,
    failures,
  };
}

/**
 * 跨格式保护：从待删除清单里挑出「必须保留的 RAW 原片」。
 * 规则：待删项是 RAW，且它的 JPEG 配对仍在库里（不在本次删除清单里，或即使
 * 在也一并保 RAW）→ 跳过删除。
 * 返回 { removable, protected }，protected 项带可读原因供前端展示。
 */
export function splitRawProtection(removeIds = []) {
  const ids = (Array.isArray(removeIds) ? removeIds : []).map(Number).filter((n) => n > 0);
  if (!ids.length) return { removable: [], protected: [] };
  const rows = db
    .prepare(`SELECT id, abs_path FROM images WHERE id IN (${ids.map(() => '?').join(',')})`)
    .all(...ids);
  const pairs = findRawPairs();
  const rawWithJpeg = new Set(pairs.map((p) => p.rawId));
  const removable = [];
  const protectedIds = [];
  for (const r of rows) {
    if (isRawPath(r.abs_path) && rawWithJpeg.has(Number(r.id))) {
      protectedIds.push({ id: Number(r.id), reason: '跨格式保护：RAW 原片与其 JPEG 配对仍在库中，已保留' });
    } else {
      removable.push(Number(r.id));
    }
  }
  return { removable, protected: protectedIds };
}
