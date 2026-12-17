// @ts-check
/**
 * 批量修正 EXIF 拍摄时间（时区错乱场景）。
 *
 * 为什么是「原地改字节」而不是重新编码：
 * - 相机写进 EXIF 的时间是固定 19 字节 ASCII `YYYY:MM:DD HH:MM:SS`，平移几小时后
 *   长度不变，直接在 JPEG 的 APP1/Exif 段里改写这 19 个字节即可，像素数据一字节不碰
 *   （无重编码损失、不破坏 RAW/色彩/缩略图，改坏了也能用撤销栈恢复）。
 * - 支持同时改写 OffsetTime*（0x9010/0x9011/0x9012，形如 `+08:00`），前提是原文件里本来就有。
 * - 只处理 JPEG；其它格式明确返回 skipped，不假装成功。
 *
 * 纯函数 `patchExifTimeBuffer(buf, deltaMinutes, offset)` 便于单测；写盘由调用方负责。
 */
import fs from 'node:fs';

const TAG_DATETIME = 0x0132;
const TAG_EXIF_IFD = 0x8769;
const TAG_DATETIME_ORIGINAL = 0x9003;
const TAG_DATETIME_DIGITIZED = 0x9004;
const TAG_OFFSET_TIME = 0x9010;
const TAG_OFFSET_TIME_ORIGINAL = 0x9011;
const TAG_OFFSET_TIME_DIGITIZED = 0x9012;

const SHIFT_TAGS = new Set([TAG_DATETIME, TAG_DATETIME_ORIGINAL, TAG_DATETIME_DIGITIZED]);
const OFFSET_TAGS = new Set([TAG_OFFSET_TIME, TAG_OFFSET_TIME_ORIGINAL, TAG_OFFSET_TIME_DIGITIZED]);

const p2 = (n) => String(n).padStart(2, '0');

/** 解析 `YYYY:MM:DD HH:MM:SS` → UTC 毫秒（只做墙上时钟算术，不涉时区/DST） */
function parseExifDate(s) {
  const m = String(s).match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
  if (!m) return NaN;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return NaN;
  return Date.UTC(y, mo - 1, d, h, mi, se);
}

function formatExifDate(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}:${p2(d.getUTCMonth() + 1)}:${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
}

/** 找到 JPEG 里 APP1/Exif 段载荷（"Exif\0\0" 之后的部分）在文件中的起始偏移；没有返回 -1 */
function findExifTiffOffset(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return -1;
  let off = 2;
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) return -1;
    const marker = buf[off + 1];
    if (marker === 0xd9 || marker === 0xda) return -1; // EOI / SOS：后面没有元数据段了
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      off += 2;
      continue;
    }
    const len = buf.readUInt16BE(off + 2);
    if (len < 2) return -1;
    if (marker === 0xe1 && len >= 8 && buf.toString('latin1', off + 4, off + 8) === 'Exif') {
      const tiff = off + 4 + 6; // FF E1 <len> "Exif\0\0" TIFF头
      if (tiff + 8 <= off + 2 + len) return tiff;
    }
    off += 2 + len;
  }
  return -1;
}

/**
 * 原地改写 JPEG buffer 里的 EXIF 时间。
 * @param {Buffer} buf 整个 JPEG 文件内容（会被直接修改）
 * @param {number} deltaMinutes 平移分钟数（+ = 时间往后调）
 * @param {string} [offset] 形如 '+08:00' / '-05:00'；提供时改写已存在的 OffsetTime* 标签
 * @returns {{changed:number, dates:string[], offsets:number, firstDateMs:number}}
 */
export function patchExifTimeBuffer(buf, deltaMinutes, offset = '') {
  const res = { changed: 0, dates: [], offsets: 0, firstDateMs: NaN };
  const delta = Math.round(Number(deltaMinutes) || 0);
  const tiff = findExifTiffOffset(buf);
  if (tiff < 0) return res;
  const le = buf.toString('latin1', tiff, tiff + 2) === 'II';
  if (!le && buf.toString('latin1', tiff, tiff + 2) !== 'MM') return res;
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  if (u16(tiff + 2) !== 42) return res;
  const ifd0 = tiff + u32(tiff + 4);
  const seen = new Set();

  const walk = (ifdOff) => {
    if (!ifdOff || ifdOff + 2 > buf.length || seen.has(ifdOff)) return;
    seen.add(ifdOff);
    const count = u16(ifdOff);
    for (let i = 0; i < count; i++) {
      const e = ifdOff + 2 + i * 12;
      if (e + 12 > buf.length) break;
      const tag = u16(e);
      const type = u16(e + 2);
      const n = u32(e + 4);
      const valOff = e + 8;
      if (tag === TAG_EXIF_IFD && type === 4 && n === 1) {
        walk(tiff + u32(valOff));
        continue;
      }
      const isDate = SHIFT_TAGS.has(tag) && type === 2 && n >= 19;
      const isOffset = !!offset && OFFSET_TAGS.has(tag) && type === 2 && n >= 6;
      if (!isDate && !isOffset) continue;
      const dataOff = n <= 4 ? valOff : tiff + u32(valOff);
      if (dataOff + (isDate ? 19 : 6) > buf.length) continue;
      if (isDate) {
        const oldText = buf.toString('latin1', dataOff, dataOff + 19);
        const ms = parseExifDate(oldText);
        if (Number.isNaN(ms)) continue;
        const next = formatExifDate(ms + delta * 60000);
        if (next.length !== 19) continue;
        buf.write(next, dataOff, 19, 'latin1');
        res.changed++;
        res.dates.push(next);
        if (Number.isNaN(res.firstDateMs)) res.firstDateMs = ms + delta * 60000;
      } else {
        // OffsetTime* 是 '+08:00\0' —— 只改前 6 字节，保留 NUL
        const m = String(offset).match(/^([+-])(\d{2}):?(\d{2})$/);
        if (!m) continue;
        buf.write(`${m[1]}${m[2]}:${m[3]}`, dataOff, 6, 'latin1');
        res.offsets++;
      }
    }
  };

  try {
    walk(ifd0);
  } catch {
    return { changed: 0, dates: [], offsets: 0, firstDateMs: NaN };
  }
  return res;
}

/** 读文件是否被识别为可改的 JPEG（仅凭魔数） */
export function isJpegFile(absPath) {
  try {
    const fd = fs.openSync(absPath, 'r');
    try {
      const head = Buffer.alloc(2);
      fs.readSync(fd, head, 0, 2, 0);
      return head[0] === 0xff && head[1] === 0xd8;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}