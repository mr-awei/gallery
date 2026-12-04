#!/usr/bin/env node
/**
 * 下载随包分发的 ImageMagick 便携版（Windows Q16 x64）到 bin/imagemagick/。
 *
 * 为什么单独放一个脚本：二进制约 30MB，不进仓库；打包（electron-builder）需要它存在。
 * 已经存在就跳过，CI 与本地都能反复执行。
 *
 * 下载失败（网络受限）时，脚本会把「手动放置路径」打清楚，不静默失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const VERSION = '7.1.2-36';
/**
 * 优先 HDRI 构建：EXR/HDR 这类浮点源在 Q16（非 HDRI）上读入时会把 >1.0 的高光截断，
 * 之后再写任何格式都补不回来。HDRI 只大 0.7MB，没理由省。
 * GitHub 偶发连不上时回退到普通 Q16，至少保证格式转换可用（界面会提示精度限制）。
 */
const ASSETS = [
  `ImageMagick-${VERSION}-portable-Q16-HDRI-x64.7z`,
  `ImageMagick-${VERSION}-portable-Q16-x64.7z`,
];
const urlOf = (asset) => `https://github.com/ImageMagick/ImageMagick/releases/download/${VERSION}/${asset}`;
const DEST = path.resolve('bin/imagemagick');
const MAGICK = path.join(DEST, 'magick.exe');

if (fs.existsSync(MAGICK)) {
  try {
    const v = execFileSync(MAGICK, ['-version'], { encoding: 'utf8' }).split('\n')[0];
    console.log(`[magick] 已存在：${v}`);
    process.exit(0);
  } catch {
    console.log('[magick] 已存在但无法执行，重新下载…');
  }
}

console.log('[magick] 开始下载（约 12MB）…');
fs.mkdirSync(DEST, { recursive: true });

/** @type {{asset:string, file:string, buffer:Buffer}|null} */
let got = null;
const failures = [];
for (const asset of ASSETS) {
  const tmpFile = path.join(DEST, `${asset}.download`);
  console.log(`[magick] 尝试 ${asset} …`);
  try {
    const res = await fetch(urlOf(asset), { redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length < 1024 * 1024) throw new Error(`下载内容过小（${buffer.length} 字节）`);
    fs.writeFileSync(tmpFile, buffer);
    got = { asset, file: tmpFile, buffer };
    break;
  } catch (err) {
    fs.rmSync(tmpFile, { force: true });
    failures.push(`${asset}: ${err.message}`);
    console.warn(`[magick] 失败：${err.message}`);
  }
}

if (!got) {
  console.error(`[magick] 下载失败：\n  ${failures.join('\n  ')}`);
  console.error(`[magick] 可手动下载 ${urlOf(ASSETS[0])}`);
  console.error(`[magick] 用 7-Zip / Bandizip 解压，把 magick.exe 及其同目录文件放到：${DEST}`);
  process.exit(1);
}

console.log(`[magick] 解压 ${got.asset}…`);
try {
  // Windows 10+ 自带 bsdtar，可解 7z
  execFileSync('tar', ['-xf', got.file, '-C', DEST], { stdio: 'inherit' });
} catch (err) {
  console.error(`[magick] 解压失败：${err.message}`);
  console.error(`[magick] 请手动用 7-Zip 解压 ${got.file} 到 ${DEST}`);
  process.exit(1);
} finally {
  fs.rmSync(got.file, { force: true });
}

if (!fs.existsSync(MAGICK)) {
  console.error(`[magick] 解压后没有找到 ${MAGICK}，请检查压缩包结构`);
  process.exit(1);
}
console.log(`[magick] 完成：${execFileSync(MAGICK, ['-version'], { encoding: 'utf8' }).split('\n')[0]}`);
