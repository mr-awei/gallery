#!/usr/bin/env node
/**
 * 视觉回归截图测试。
 *
 * 流程：Electron 打开 test/visual/fixtures/*.html（引用生产 CSS）→ 截图 →
 * 与 test/visual/baseline/*.png 逐像素比对。
 * - 基线不存在：自动写入基线（首次运行 / 新增 fixture），并以「已创建」通过；
 * - `--update`：覆盖基线（确认样式变更是预期的之后再用）；
 * - 超过阈值：失败，并把差异图写到系统临时目录（不污染仓库）。
 *
 * 只比较「同一台机器」的画面：字体渲染与 GPU 合成在不同机器上本来就有差异，
 * 基线跟着仓库走时，请在 CI 使用的同一镜像里生成。
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = path.join(ROOT, 'test', 'visual', 'fixtures');
const BASELINE = path.join(ROOT, 'test', 'visual', 'baseline');
const ARTIFACTS = path.join(os.tmpdir(), 'tuku-visual');
const WIDTH = 1280;
const HEIGHT = 800;
/** 单通道亮度差超过它才算「变了」：抗锯齿与字体边缘的小抖动不该让测试变红 */
const PIXEL_TOLERANCE = 10;
/** 允许的差异像素占比：0.2% 以内视为渲染噪声 */
const DIFF_RATIO_LIMIT = 0.002;

const update = process.argv.includes('--update');

const files = fs
  .readdirSync(FIXTURES)
  .filter((n) => n.endsWith('.html'))
  .sort()
  .map((n) => path.join(FIXTURES, n));

if (!files.length) {
  console.error('[visual] test/visual/fixtures 下没有 .html');
  process.exit(1);
}

await fsp.mkdir(ARTIFACTS, { recursive: true });
await fsp.mkdir(BASELINE, { recursive: true });

const electron = require('electron');
const code = await new Promise((resolve) => {
  const child = spawn(electron, [path.join(ROOT, 'scripts', 'visual-runner.cjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      VISUAL_OUT: ARTIFACTS,
      VISUAL_FILES: JSON.stringify(files),
      VISUAL_WIDTH: String(WIDTH),
      VISUAL_HEIGHT: String(HEIGHT),
    },
    stdio: 'inherit',
  });
  child.on('close', resolve);
});
if (code !== 0) {
  console.error(`[visual] 截图进程退出码 ${code}`);
  process.exit(1);
}

/** 读成 RGBA 原始像素，尺寸也一并对齐（尺寸变了本身就是回归） */
async function loadPng(file) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: 4 };
}

/** 生成差异图：未变的像素压暗，变化像素涂红 */
async function writeDiff(a, b, outFile) {
  const buf = Buffer.alloc(a.data.length);
  for (let i = 0; i < a.data.length; i += a.channels) {
    const changed =
      Math.abs(a.data[i] - b.data[i]) > PIXEL_TOLERANCE ||
      Math.abs(a.data[i + 1] - b.data[i + 1]) > PIXEL_TOLERANCE ||
      Math.abs(a.data[i + 2] - b.data[i + 2]) > PIXEL_TOLERANCE;
    if (changed) {
      buf[i] = 255;
      buf[i + 1] = 0;
      buf[i + 2] = 0;
      buf[i + 3] = 255;
    } else {
      const g = Math.round(a.data[i] * 0.25);
      buf[i] = g;
      buf[i + 1] = g;
      buf[i + 2] = g;
      buf[i + 3] = 255;
    }
  }
  await sharp(buf, { raw: { width: a.width, height: a.height, channels: 4 } }).png().toFile(outFile);
}

let failed = 0;
let created = 0;
for (const file of files) {
  const name = path.basename(file, '.html');
  const shot = path.join(ARTIFACTS, `${name}.png`);
  const base = path.join(BASELINE, `${name}.png`);
  if (!fs.existsSync(shot)) {
    console.error(`[visual] 没有截到 ${name}.png`);
    failed++;
    continue;
  }
  if (update || !fs.existsSync(base)) {
    await fsp.copyFile(shot, base);
    console.log(`[visual] ${update ? '已更新' : '已创建'}基线 ${name}.png`);
    created++;
    continue;
  }
  const a = await loadPng(base);
  const b = await loadPng(shot);
  if (a.width !== b.width || a.height !== b.height) {
    console.error(`[visual] ${name}: 尺寸变了 ${a.width}x${a.height} → ${b.width}x${b.height}`);
    failed++;
    continue;
  }
  let changed = 0;
  const total = a.width * a.height;
  for (let i = 0; i < a.data.length; i += a.channels) {
    if (
      Math.abs(a.data[i] - b.data[i]) > PIXEL_TOLERANCE ||
      Math.abs(a.data[i + 1] - b.data[i + 1]) > PIXEL_TOLERANCE ||
      Math.abs(a.data[i + 2] - b.data[i + 2]) > PIXEL_TOLERANCE
    ) {
      changed++;
    }
  }
  const ratio = changed / total;
  if (ratio > DIFF_RATIO_LIMIT) {
    const diffFile = path.join(ARTIFACTS, `${name}.diff.png`);
    await writeDiff(a, b, diffFile);
    console.error(
      `[visual] ${name}: 差异 ${(ratio * 100).toFixed(3)}%（上限 ${(DIFF_RATIO_LIMIT * 100).toFixed(1)}%）→ ${diffFile}`
    );
    failed++;
  } else {
    console.log(`[visual] ${name}: 通过（差异 ${(ratio * 100).toFixed(3)}%）`);
  }
}

if (failed) {
  console.error(`[visual] ${failed} 项失败；确认是预期改动后跑 npm run visual:update 更新基线`);
  process.exit(1);
}
console.log(`[visual] 全部通过（${files.length} 项，创建/更新 ${created} 项）`);
