// @ts-check
// 格式转换核心：预检（哪些图换了格式会变样）与单张转换（副本 / 覆盖）。
//
// 约定：
// - 解码/编码全部交给 ImageMagick，sharp 只在「原本就支持」的格式上做快速路径（这里不用）。
// - 输出先写同目录 .tmp（用 `PNG:/x.tmp` 这种 coder 前缀指定格式，避免目录监听把半成品当图片扫走），
//   成功后再原子 rename 到最终文件名；失败清理临时文件，绝不留半截图。
// - 副本入库会继承原图的标签/评分/收藏/颜色旗标/文件夹归属，避免转个格式就变成孤儿素材。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { db, getLibraryGeneration, getThumbDir } from '../db.js';
import {
  getImage,
  ingest,
  toDTO,
  indexPhash,
  translateError,
} from '../library.js';
import { removeThumbFiles } from '../thumbs.js';
import { invalidateQuality } from '../quality.js';
import { computePHash } from '../phash.js';
import { md5File } from './hash.js';
import { clearEditHistory } from './undo.js';
import { isReadonlyPath, READONLY_ERROR } from './readonly.js';
import * as nd from './nondestructive.js';
import * as clip from '../clip.js';
import * as instance from './instance-embed.js';
import { identify, identifyMany, convert as magickConvert, detect } from './imagemagick.js';
import {
  getFormat,
  normalizeSourceKey,
  normalizeMagickFormat,
  formatWarnings,
  buildEncodeArgs,
} from './convert-formats.js';

/** 目标格式在 ImageMagick 里的 coder 名（临时文件用 `CODER:xxx.tmp` 指定输出格式） */
const CODER = {
  png: 'PNG',
  tiff: 'TIFF',
  webp: 'WEBP',
  avif: 'AVIF',
  jxl: 'JXL',
  jp2: 'JP2',
  bmp: 'BMP',
  tga: 'TGA',
  ppm: 'PPM',
  pnm: 'PNM',
  pam: 'PAM',
  qoi: 'QOI',
  pcx: 'PCX',
  sgi: 'SGI',
  sun: 'SUN',
  viff: 'VIFF',
  dpx: 'DPX',
  exr: 'EXR',
  dds: 'DDS',
  psd: 'PSD',
  pgm: 'PGM',
  pbm: 'PBM',
  ico: 'ICO',
  gif: 'GIF',
  jpeg: 'JPEG',
};

/** 覆盖前的原文件备份目录：放在应用数据目录下（库目录里会被扫描/监听，不能放） */
function backupDir() {
  return path.join(path.dirname(getThumbDir()), 'convert-backups');
}

/** 同目录唯一文件名：只换扩展名，重名加序号，绝不覆盖别的文件 */
function uniqueOutPath(src, ext, dir = path.dirname(src)) {
  const parsed = path.parse(src);
  const base = path.join(dir, parsed.name);
  let candidate = `${base}.${ext}`;
  let i = 1;
  while (fs.existsSync(candidate)) candidate = `${base}-${i++}.${ext}`;
  return candidate;
}

/**
 * 用户自选的副本保存位置：必须已经存在、是文件夹、可写。
 * 不替他建目录 —— 选错盘符/选到文件时应该说清是哪一步不对，而不是悄悄在别处建一棵树。
 */
async function resolveOutDir(raw) {
  if (!raw) return null;
  const dir = path.resolve(String(raw));
  const st = await fsp.stat(dir).catch(() => null);
  if (!st || !st.isDirectory()) throw new Error(`保存位置不可用（不是文件夹）：${dir}`);
  await fsp.access(dir, fs.constants.W_OK).catch(() => {
    throw new Error(`保存位置没有写入权限：${dir}`);
  });
  return dir;
}

function tempPathFor(dir, ext) {
  return path.join(dir, `.tuku-conv-${crypto.randomBytes(6).toString('hex')}.${ext}.tmp`);
}

/** 这些格式基本不做压缩，输出体积可以直接按像素算 */
const UNCOMPRESSED = new Set(['bmp', 'tga', 'ppm', 'pnm', 'pam', 'pcx', 'sgi', 'sun', 'viff', 'dds', 'dpx', 'psd', 'exr']);

function fmtBytes(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

/** 粗估输出体积：无压缩格式按像素算，压缩格式给一个基于源文件的上限 */
export function estimateOutputBytes(info, target, sourceBytes) {
  const w = Math.max(1, Number(info?.width) || 0);
  const h = Math.max(1, Number(info?.height) || 0);
  const channels = info?.hasAlpha && target.alpha ? 4 : 3;
  // 按源图实际位深算，而不是目标的最高能力：8 位源转 PNG 不该按 16 位估成两倍
  const depth = Math.min(Number(info?.depth) || 8, Number(target.maxDepth) || 8);
  const sampleBytes = depth > 8 ? 2 : 1;
  const raw = w * h * channels * sampleBytes;
  if (UNCOMPRESSED.has(target.key)) return Math.round(raw * 1.1);
  return Math.round(Math.min(raw, Math.max(Number(sourceBytes || 0) * 2, 8 * 1024 * 1024)));
}

/**
 * 写盘前看一眼磁盘：无压缩 TIFF/BMP 的体积能是源图的十倍，
 * 覆盖模式还要再留一份备份。写到一半磁盘满是最糟的失败方式（半截图 + 旧图已删）。
 */
async function assertDiskSpace(dir, need) {
  if (!(need > 0)) return;
  const st = await fsp.statfs(dir).catch(() => null);
  if (!st) return; // 拿不到磁盘信息（部分网络盘）就不要凭空拦人
  const free = Number(st.bavail) * Number(st.bsize);
  const margin = 64 * 1024 * 1024;
  if (free < need + margin) {
    throw new Error(`磁盘空间不足：预计还需要 ${fmtBytes(need)}，当前可用 ${fmtBytes(free)}（${dir}）`);
  }
}

/* 备份只增不减会把用户磁盘悄悄吃光：保留最近 200 份 / 2GB / 30 天，超出按时间从旧到新清理 */
const BACKUP_MAX_FILES = 200;
const BACKUP_MAX_BYTES = 2 * 1024 ** 3;
const BACKUP_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

async function pruneBackups() {
  const dir = backupDir();
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch {
    return 0;
  }
  const files = [];
  for (const name of names) {
    const p = path.join(dir, name);
    try {
      const s = await fsp.stat(p);
      if (s.isFile()) files.push({ p, size: s.size, mtime: s.mtimeMs });
    } catch {
      /* 正被别的进程占用：下次再清 */
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const now = Date.now();
  let kept = 0;
  let removed = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const tooMany = i >= BACKUP_MAX_FILES;
    const tooOld = now - f.mtime > BACKUP_MAX_AGE_MS;
    const tooBig = kept + f.size > BACKUP_MAX_BYTES;
    if (tooMany || tooOld || tooBig) {
      await fsp.rm(f.p, { force: true }).catch(() => {});
      removed++;
    } else {
      kept += f.size;
    }
  }
  return removed;
}

/**
 * 同步已有记录的文件信息（覆盖模式与「复用同源副本」共用）。
 * 缩略图必须清掉：扩展名/尺寸都变了，留着旧缩略图会一直显示旧图。
 */
async function refreshRowFile(row, outPath, outInfo, target) {
  const id = Number(row.id);
  const bytesAfter = fs.statSync(outPath).size;
  const phash = await computePHash(outPath).catch(() => '');
  let md5 = '';
  try {
    md5 = await md5File(outPath);
  } catch {
    /* 指纹失败不影响转换结果 */
  }
  let mtime = Number(row.fs_mtime || 0) + 1;
  try {
    mtime = Math.max(Math.round(fs.statSync(outPath).mtimeMs / 1000), mtime);
  } catch {
    /* 用递增兜底 */
  }
  db.prepare(
    'UPDATE images SET width = ?, height = ?, size_bytes = ?, phash = ?, fs_mtime = ?, md5 = ?, abs_path = ?, mime = ?, thumb = NULL WHERE id = ?'
  ).run(outInfo.width, outInfo.height, bytesAfter, phash, mtime, md5, outPath, target.mime, id);
  if (phash) indexPhash(id, phash);
  if (clip.clipReady()) clip.reembed(id, outPath);
  instance.reembed(id, outPath);
  invalidateQuality(id);
  await removeThumbFiles(id, row.thumb);
  try {
    nd.removeDerived(id);
  } catch {
    /* 派生图清不掉不影响本次写回 */
  }
  return bytesAfter;
}

/**
 * 找同一张图的「同源同格式副本」：上次转换生成的 `原名 (PNG).png`。
 * 找到就原地更新，不再生成 `原名-1.png`、`原名-2.png` —— 那会让库里堆满近似重复。
 */
function findExistingCopy(row, target, dir) {
  const parsed = path.parse(row.abs_path);
  const candidate = path.join(dir || parsed.dir, `${parsed.name}.${target.ext}`);
  const existing = db.prepare('SELECT * FROM images WHERE abs_path = ?').get(candidate);
  if (!existing || Number(existing.id) === Number(row.id)) return null;
  const baseTitle = String(row.title || path.basename(row.abs_path)).replace(/\.[^.]+$/, '');
  return String(existing.title || '') === `${baseTitle} (${target.label})` ? existing : null;
}

/**
 * 批量预检：告诉前端每张图换个格式会发生什么（丢透明 / 降位深 / 只取第一帧 / 已是该格式）。
 * 一次 identify 多张，千张批量也不会变成一千次进程启动。
 * @param {number[]} ids
 * @param {string} to
 */
export async function preflightConvert(ids, to) {
  const target = getFormat(to);
  if (!target) throw new Error(`不支持的格式：${to}`);
  const st = await detect();
  if (!st.available) throw new Error(st.error);

  const rows = [];
  for (const raw of ids || []) {
    const id = Number(raw) || 0;
    const row = id ? getImage(id) : null;
    if (row) rows.push(row);
  }
  const rowById = new Map(rows.map((r) => [Number(r.id), r]));
  const exists = rows.filter((r) => fs.existsSync(r.abs_path));
  const infoMap = await identifyMany(exists.map((r) => r.abs_path));

  const items = [];
  const blocked = [];
  for (const raw of ids || []) {
    const id = Number(raw) || 0;
    const row = rowById.get(id);
    if (!row) {
      blocked.push({ id, reason: '图片不存在（可能已被删除）' });
      continue;
    }
    if (!fs.existsSync(row.abs_path)) {
      blocked.push({ id, title: row.title || '', reason: '本地文件不存在（可能已被移动）' });
      continue;
    }
    const info = infoMap.get(row.abs_path);
    if (!info || info.error) {
      blocked.push({ id, title: row.title || '', reason: info?.error || '无法识别该图片' });
      continue;
    }
    // 用文件真实格式判断「已是该格式」：mime 可能因为外部替换文件而过期
    const from = normalizeMagickFormat(info.format) || normalizeSourceKey(row);
    if (from === target.key) {
      items.push({ id, title: row.title || '', from, skip: 'same', warnings: [] });
      continue;
    }
    items.push({
      id,
      title: row.title || '',
      from,
      width: info.width,
      height: info.height,
      depth: info.depth,
      frames: info.frames,
      hasAlpha: info.hasAlpha,
      warnings: formatWarnings(info, target),
    });
  }
  return { target, items, blocked };
}

/**
 * 单张转换。
 * @param {number} id
 * @param {{to:string, mode?:'copy'|'overwrite', outDir?:string, noCompression?:boolean, background?:string, info?:any, signal?:AbortSignal}} opts
 */
export async function convertOne(id, opts) {
  const target = getFormat(opts?.to);
  if (!target) throw new Error(`不支持的格式：${opts?.to}`);
  const row = getImage(Number(id));
  if (!row || !row.abs_path) throw new Error('图片不存在');
  if (!fs.existsSync(row.abs_path)) throw new Error('本地文件不存在（可能已被移动或删除）');

  const info = opts.info || (await identify(row.abs_path));
  const from = normalizeMagickFormat(info.format) || normalizeSourceKey(row);
  if (from === target.key) {
    return { id: Number(id), ok: true, skipped: true, reason: '已是该格式' };
  }

  const before = fs.statSync(row.abs_path).size;
  const dir = path.dirname(row.abs_path);
  // 副本可以让用户另选保存位置；覆盖没有这个选项（写回原文件）
  const outDir = opts.mode === 'overwrite' ? null : await resolveOutDir(opts.outDir);
  // 只读挂载（外接硬盘 / SD 卡）：不覆盖原图，也不往只读目录里写副本
  if (isReadonlyPath(row.abs_path) || (outDir && isReadonlyPath(outDir))) {
    throw new Error(opts.mode === 'overwrite' ? READONLY_ERROR : '保存位置位于只读挂载目录，不能写入');
  }
  // 临时文件必须落在最终目录里：跨盘 rename 会 EXDEV，磁盘检查也要查真正要写的那块盘
  const workDir = outDir || dir;
  // 覆盖模式要额外留一份原文件的空间
  const need = estimateOutputBytes(info, target, before) + (opts.mode === 'overwrite' ? before : 0);
  await assertDiskSpace(workDir, need);

  const tmp = tempPathFor(workDir, target.ext);
  const coder = CODER[target.key] || target.key.toUpperCase();
  const args = buildEncodeArgs(target, {
    info,
    noCompression: !!opts.noCompression,
    background: opts.background || '#ffffff',
  });

  try {
    await magickConvert(row.abs_path, `${coder}:${tmp}`, args, { signal: opts.signal });
    const outInfo = await identifyWithCoder(`${coder}:${tmp}`, tmp);
    if (!outInfo.width || !outInfo.height) throw new Error('转换结果无法读取（输出文件可能损坏）');

    if (opts.mode === 'overwrite') {
      return await persistOverwrite(row, tmp, outInfo, target, before);
    }
    return await persistCopy(row, tmp, outInfo, target, before, outDir);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/** identify 对无扩展名的临时文件需要 coder 前缀（TGA/ICO 这类没有强魔数的格式靠扩展名猜） */
async function identifyWithCoder(coderPath, fallbackPath) {
  try {
    return await identify(coderPath);
  } catch {
    return await identify(fallbackPath);
  }
}

/** 覆盖：备份原文件 → 换名写回 → 同步库记录 → 删旧文件 */
async function persistOverwrite(row, tmp, outInfo, target, bytesBefore) {
  const id = Number(row.id);
  const gen = getLibraryGeneration();
  const oldPath = row.abs_path;
  const oldExt = path.extname(oldPath).slice(1).toLowerCase() || 'bin';

  // 先备份：覆盖换了扩展名，撤销栈里的旧字节再写回会「内容与扩展名不符」，所以这里不挂撤销，
  // 而是把原文件原样留一份，结果里把路径告诉用户（可恢复）。
  const dir = backupDir();
  await fsp.mkdir(dir, { recursive: true });
  const backupPath = path.join(dir, `${id}-${Date.now()}.${oldExt}`);
  await fsp.copyFile(oldPath, backupPath);

  // 换扩展名后，旧的编辑历史备份仍是旧格式字节，撤销会写坏文件，直接清空
  clearEditHistory(id);
  if (gen !== getLibraryGeneration()) throw new Error('资源库已切换，本次转换已中止（原图未修改）');

  const outPath = uniqueOutPath(oldPath, target.ext);
  await fsp.rename(tmp, outPath);
  const bytesAfter = await refreshRowFile(row, outPath, outInfo, target);
  // 清理旧备份放到后台：备份多的时候 readdir 也可能慢，不该拖住转换结果
  void pruneBackups().catch(() => {});
  // 旧文件删掉；删不掉只是多一个孤儿文件，不影响使用
  try {
    await fsp.rm(oldPath, { force: true });
  } catch (err) {
    console.warn('[convert] 旧格式文件删除失败：', /** @type {Error} */ (err)?.message || err);
  }

  return {
    id,
    ok: true,
    mode: 'overwrite',
    to: target.key,
    path: outPath,
    backup: backupPath,
    bytesBefore,
    bytesAfter,
    item: toDTO(getImage(id)),
  };
}

/** 副本：写到指定目录（默认原图同目录）的新文件名并登记入库，继承原素材的标签/评分/收藏/文件夹 */
async function persistCopy(row, tmp, outInfo, target, bytesBefore, outDir = null) {
  const gen = getLibraryGeneration();
  const baseTitle = String(row.title || path.basename(row.abs_path)).replace(/\.[^.]+$/, '');
  const title = `${baseTitle} (${target.label})`;

  // 同一张图重复转同一格式：更新上次那份副本，而不是再堆一个 `原名-1.png`
  // （换了保存位置就不再复用旧位置的那份，按新位置重新生成）
  const existing = findExistingCopy(row, target, outDir);
  if (existing) {
    await fsp.rename(tmp, existing.abs_path);
    const bytesAfter = await refreshRowFile(existing, existing.abs_path, outInfo, target);
    return {
      id: Number(row.id),
      newId: Number(existing.id),
      ok: true,
      reused: true,
      mode: 'copy',
      to: target.key,
      path: existing.abs_path,
      bytesBefore,
      bytesAfter,
      item: toDTO(getImage(Number(existing.id))),
    };
  }

  const outPath = uniqueOutPath(row.abs_path, target.ext, outDir || undefined);
  await fsp.rename(tmp, outPath);
  const bytesAfter = fs.statSync(outPath).size;

  const r = await ingest({
    absPath: outPath,
    source: 'convert',
    keyword: row.keyword || '',
    title,
    tags: row.tags || '',
    // 用户自己点名要转的图：不套「最小体积/最低分辨率/查重」这些给采集定的门槛
    skipQuality: true,
    skipPhashDupe: true,
    libGeneration: gen,
  });
  if (!r.ok) {
    return {
      id: Number(row.id),
      ok: false,
      mode: 'copy',
      to: target.key,
      path: outPath,
      reason: r.reason || '入库失败',
      bytesBefore,
      bytesAfter,
    };
  }
  const newId = Number(r.id);
  // 元数据继承：ingest 只落文件信息，标签之外的评分/收藏/颜色要手动带过去
  try {
    db.prepare('UPDATE images SET rating = ?, favorite = ?, color_label = ? WHERE id = ?').run(
      Number(row.rating) || 0,
      row.favorite ? 1 : 0,
      row.color_label || '',
      newId
    );
    // 虚拟文件夹不会按路径自动归属，这里把原素材的归属复制一份
    const links = db.prepare('SELECT folder_id FROM image_folders WHERE image_id = ?').all(row.id);
    const ins = db.prepare('INSERT OR IGNORE INTO image_folders(image_id, folder_id) VALUES (?, ?)');
    for (const l of links) ins.run(newId, l.folder_id);
  } catch {
    /* 元数据继承失败不影响文件本身 */
  }

  return {
    id: Number(row.id),
    newId,
    ok: true,
    mode: 'copy',
    to: target.key,
    path: outPath,
    bytesBefore,
    bytesAfter,
    item: toDTO(getImage(newId)),
  };
}

/** 对外入口：把底层报错翻译成可读提示（沿用增强的同一套错误翻译） */
export async function convertImage(id, opts) {
  try {
    return await convertOne(id, opts);
  } catch (err) {
    // 用户主动取消：不要翻译成「转换失败」，上层按取消处理
    if (/** @type {any} */ (err)?.name === 'AbortError') throw err;
    const row = getImage(Number(id));
    throw translateError(err, row?.abs_path || '');
  }
}
