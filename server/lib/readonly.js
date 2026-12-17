// @ts-check
/**
 * 只读挂载目录（外接硬盘 / SD 卡）：能显示、能浏览、能打分，但不改移动设备上的数据。
 *
 * 规则：
 * - 任何落在 readonlyDirs 里的原图：不删除、不移动、不覆盖、不转换写回（编辑/增强/转换覆盖一律拒绝）。
 * - 唯一允许的写操作：同目录的 XMP sidecar（选片结果），Lightroom / Capture One 直接读。
 * - 「从库中移除」（去留左滑、相似清理）对只读图只删库记录、保留文件，等同于 unlink。
 * - 路径判定按路径段（path.relative），不能用裸 startsWith（C:\card2 会被 C:\card 命中）。
 */
import path from 'node:path';
import { getSettings } from '../db.js';

/** 规范化目录列表：去空、去重、转绝对路径 */
export function normalizeReadonlyDirs(list) {
  const raw = Array.isArray(list) ? list : [];
  const out = [];
  for (const item of raw) {
    const s = String(item || '').trim();
    if (!s) continue;
    const abs = path.resolve(s);
    if (!out.includes(abs)) out.push(abs);
  }
  return out;
}

/** 当前生效的只读目录（绝对路径） */
export function listReadonlyDirs(settings = getSettings()) {
  return normalizeReadonlyDirs(settings?.readonlyDirs);
}

/** p 是否落在某个只读挂载目录里（含目录本身） */
export function isReadonlyPath(p, settings = getSettings()) {
  if (!p) return false;
  const target = path.resolve(String(p));
  return listReadonlyDirs(settings).some((root) => {
    const rel = path.relative(root, target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}

export const READONLY_ERROR = '该素材位于只读挂载目录（外接硬盘 / SD 卡），已阻止修改原文件';

/** 写原图前的闸门：只读目录直接抛错，调用方据此提示用户 */
export function assertWritable(p, settings = getSettings()) {
  if (isReadonlyPath(p, settings)) throw new Error(READONLY_ERROR);
}