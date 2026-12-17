// @ts-check
/**
 * 只读挂载目录（外接硬盘 / SD 卡）：能显示、能浏览、能打分，但不改移动设备上的数据。
 *
 * 规则：
 * - 任何落在 readonlyDirs 里的原图：不删除、不移动、不覆盖、不转换写回（编辑/增强/转换覆盖一律拒绝）。
 * - 默认不写任何文件；只有用户显式开启 readonlyXmpSidecar，才允许同目录 XMP sidecar。
 *   开启后 Lightroom / Capture One 可直接读取，但「不修改移动设备数据」不再成立，界面必须明说。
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
export const READONLY_XMP_ERROR = '严格只读已阻止写入 XMP；评分和色标仍保存在 TuKu。若要让 Lightroom / Capture One 直接读取，请在「设置 → 数据与维护 → 只读挂载」显式允许 XMP sidecar（会在外接盘新增或更新 .xmp 文件）';

/** XMP 是唯一可例外开放的写入；默认严格只读。返回空串表示允许。 */
export function xmpWriteBlockReason(p, settings = getSettings()) {
  return isReadonlyPath(p, settings) && settings?.readonlyXmpSidecar !== true ? READONLY_XMP_ERROR : '';
}

/** 写原图前的闸门：只读目录直接抛错，调用方据此提示用户 */
export function assertWritable(p, settings = getSettings()) {
  if (isReadonlyPath(p, settings)) throw new Error(READONLY_ERROR);
}