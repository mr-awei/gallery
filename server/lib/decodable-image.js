// @ts-check
/**
 * 给「只认普通 JPEG/PNG 的解码器」用的输入。
 *
 * RAW（CR2/NEF/ARW…）、PSD、HEIC 这些格式 sharp/libvips 要么读不了，
 * 要么抛 `tiff2vips: Old-style JPEG compression support is not configured`。
 * 但它们自己就带一张预览 JPEG —— 项目里抽预览的代码（缩略图那条路）已经很成熟，
 * 这里统一复用，避免 CLIP / 人脸检测 / 人脸裁切各写一份、各错一次。
 */
import fsp from 'node:fs/promises';
import { db } from '../db.js';
import { designThumbJpeg, isDesignLikePath } from './design-thumb.js';
import { existingThumbPath, mtimeOf } from '../thumbs.js';

/**
 * 普通格式原样返回路径（零拷贝）；特殊格式返回能直接喂给 sharp / transformers 的 JPEG Buffer。
 * 抽不出预览时也返回原路径 —— 让调用方按原样失败，报错至少还指向这个文件。
 *
 * @param {string} absPath
 * @param {{ width?: number, quality?: number }} [opts]
 * @returns {Promise<string|Buffer>}
 */
export async function decodableImageInput(absPath, { width = 512, quality = 82 } = {}) {
  const p = String(absPath || '');
  if (!p || !isDesignLikePath(p)) return p;

  // 640 的缩略图缓存足够 CLIP（输入才 224）用；人脸检测/裁切需要更高分辨率，跳过缓存
  const row = db.prepare('SELECT id FROM images WHERE abs_path = ?').get(p);
  const cached = width <= 640 && row ? existingThumbPath(Number(row.id), mtimeOf(p)) : '';
  if (cached) {
    try {
      return await fsp.readFile(cached);
    } catch {
      /* 缓存损坏 / 被清掉：下面重抽 */
    }
  }
  const t = await designThumbJpeg(p, { width, quality }).catch(() => null);
  return t?.buffer?.length ? t.buffer : p;
}
