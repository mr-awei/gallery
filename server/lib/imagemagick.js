// @ts-check
// ImageMagick 可执行文件探测与调用（格式转换功能的地基）。
//
// 为什么不用 sharp：sharp/libvips 只能写 jpeg/png/webp/avif/tiff，BMP/TGA/PNM/JP2/PSD/EXR
// 这些要么写不了、要么读不了。格式转换需要真正的多格式编解码，所以随包分发 ImageMagick 便携版。
//
// 安全：一律 execFile + 参数数组（不经过 shell），用户输入只用于白名单格式 key 到参数的映射，
// 绝不会把字符串拼进命令行。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TIMEOUT_MS = 180_000;

/**
 * 单进程资源上限：一张两亿像素的 TIFF/EXR 不该把整台机器拖死。
 * time 单位是秒，这里比外层 execFile 的超时略短，让它自己先体面失败。
 */
const LIMITS = [
  '-limit', 'memory', '512MiB',
  '-limit', 'map', '1GiB',
  '-limit', 'disk', '4GiB',
  '-limit', 'time', '150',
];

/** @type {{available:boolean, bin:string, version:string, error:string, quantum:number, hdri:boolean}|null} */
let cached = null;

function binCandidates() {
  const out = [];
  // 1) 显式指定（排查/自定义安装）
  if (process.env.TUKU_MAGICK) out.push(process.env.TUKU_MAGICK);
  // 2) 打包后：resources/imagemagick/magick.exe
  const resPath = /** @type {any} */ (process).resourcesPath;
  if (resPath) out.push(path.join(resPath, 'imagemagick', 'magick.exe'));
  // 3) 源码运行：<repo>/bin/imagemagick/magick.exe
  out.push(path.resolve(HERE, '../../bin/imagemagick/magick.exe'));
  out.push(path.resolve(process.cwd(), 'bin/imagemagick/magick.exe'));
  return [...new Set(out.filter(Boolean))];
}

function parseVersion(text) {
  const m = String(text).match(/ImageMagick\s+([\w.-]+)/);
  return m ? m[1] : String(text).split(/\r?\n/)[0].trim();
}

/** 量子深度与是否 HDRI：Q16 非 HDRI 会把 EXR/HDR 的 >1.0 高光截断，界面据此提示 */
function parseBuild(text) {
  const m = String(text).match(/Q(\d+)(-HDRI)?/);
  return { quantum: m ? Number(m[1]) : 16, hdri: !!(m && m[2]) };
}

/** execFile 封装：统一超时、缓冲上限、隐藏窗口；signal 用于「取消任务」时真正杀掉进程 */
function run(bin, args, timeoutMs = DEFAULT_TIMEOUT_MS, signal) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true, signal },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || '').trim() || err.message || 'ImageMagick 执行失败';
          const e = new Error(detail);
          // @ts-ignore
          e.code = err.code;
          // @ts-ignore
          e.killed = err.killed;
          // @ts-ignore
          e.name = err.name; // AbortError：调用方据此区分「取消」与「失败」
          reject(e);
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
  });
}

/**
 * 探测可用的 magick：TUKU_MAGICK → resources/imagemagick → bin/imagemagick → PATH。
 * 结果缓存（成功与失败都缓存）：批量转换时不能每张图都起一次 -version。
 */
export async function detect({ refresh = false } = {}) {
  if (cached && !refresh) return cached;
  const tried = [];
  for (const bin of binCandidates()) {
    if (!fs.existsSync(bin)) {
      tried.push(`未找到 ${bin}`);
      continue;
    }
    try {
      const { stdout } = await run(bin, ['-version'], 15_000);
      cached = { available: true, bin, version: parseVersion(stdout), error: '', ...parseBuild(stdout) };
      return cached;
    } catch (err) {
      tried.push(`${bin}: ${/** @type {Error} */ (err).message}`);
    }
  }
  // 系统装过 ImageMagick 时兜底走 PATH
  try {
    const { stdout } = await run('magick', ['-version'], 15_000);
    cached = { available: true, bin: 'magick', version: parseVersion(stdout), error: '', ...parseBuild(stdout) };
    return cached;
  } catch (err) {
    tried.push(`PATH: ${/** @type {Error} */ (err).message}`);
  }
  cached = {
    available: false,
    bin: '',
    version: '',
    quantum: 16,
    hdri: false,
    error:
      '未找到 ImageMagick，格式转换暂不可用。可运行 npm run fetch:magick 自动下载，' +
      '或把便携版解压到 bin/imagemagick/（打包后为 resources/imagemagick/）。' +
      (tried.length ? `探测详情：${tried.slice(-2).join('；')}` : ''),
  };
  return cached;
}

export async function magickAvailable() {
  return (await detect()).available;
}

/** 确保可用，不可用时抛出人话错误（调用方直接展示） */
export async function requireMagick() {
  const st = await detect();
  if (!st.available) throw new Error(st.error);
  return st;
}

/**
 * 批量读源图属性：位深 / 通道 / 帧数 / 色彩空间。
 * 一次进程读多张（Windows 命令行有长度上限，按 24 个一组切），
 * 否则预检 200 张图就要起 200 个进程。
 * @param {string[]} files
 */
export async function identifyMany(files) {
  const st = await requireMagick();
  const fmt = '%m\t%w\t%h\t%z\t%[colorspace]\t%n\t%A\t%[channels]';
  /** @type {Map<string, any>} */
  const out = new Map();
  const list = [...new Set(files.filter(Boolean))];
  for (let i = 0; i < list.length; i += 24) {
    const chunk = list.slice(i, i + 24);
    const r = await run(st.bin, ['identify', ...LIMITS, '-format', `${fmt}\n`, ...chunk]).catch(() => null);
    if (!r) {
      // 一批里只要有一张坏图，identify 会整批非 0 退出：退回逐张，别让一张坏图拖垮整批预检
      for (const f of chunk) {
        try {
          const one = await identify(f);
          out.set(f, one);
        } catch (e) {
          out.set(f, { error: /** @type {Error} */ (e).message });
        }
      }
      continue;
    }
    const lines = r.stdout.split(/\r?\n/).filter(Boolean);
    for (let j = 0; j < chunk.length; j++) {
      const line = lines[j];
      if (!line) continue;
      out.set(chunk[j], parseIdentifyLine(line));
    }
  }
  return out;
}

function parseIdentifyLine(line) {
  const [m, w, h, z, cs, n, a, ch] = line.split('\t');
  const channels = String(ch || '').toLowerCase();
  return {
    format: String(m || '').toLowerCase(),
    width: Number(w) || 0,
    height: Number(h) || 0,
    depth: Number(z) || 8,
    colorspace: String(cs || ''),
    frames: Number(n) || 1,
    hasAlpha: /true|yes/i.test(String(a || '')) || channels.includes('a'),
    channels,
  };
}

/** 单张属性 */
export async function identify(file) {
  const st = await requireMagick();
  const fmt = '%m\t%w\t%h\t%z\t%[colorspace]\t%n\t%A\t%[channels]';
  const { stdout } = await run(st.bin, ['identify', ...LIMITS, '-format', fmt, file]);
  const line = stdout.split(/\r?\n/).filter(Boolean)[0] || '';
  if (!line) throw new Error('无法识别该图片的格式');
  return parseIdentifyLine(line);
}

/**
 * 在原图/缩略图链路里当解码兜底：任何 ImageMagick 能读的格式 → JPEG。
 * 库内浏览新格式（BMP/TGA/JP2/PSD…）全靠它。
 * @param {string} src
 * @param {string} out
 * @param {{edge?:number, quality?:number}} [opts]
 */
export async function toJpeg(src, out, { edge = 640, quality = 80 } = {}) {
  const st = await requireMagick();
  const args = [
    ...LIMITS,
    // [0] 只取第一帧：动图/多页 TIFF/PSD 不加这一项会输出 out-0.jpg、out-1.jpg…，
    // 调用方按预期路径 rename 就会失败（而且缩略图本来也只该有一张）
    `${src}[0]`,
    '-auto-orient',
    '-resize', `${Math.max(16, edge)}x${Math.max(16, edge)}>`,
    '-background', 'white',
    '-alpha', 'remove',
    '-alpha', 'off',
    '-quality', String(Math.min(100, Math.max(40, quality))),
    out,
  ];
  await run(st.bin, args);
  return out;
}

/**
 * 通用转换：src → out，encodeArgs 由 convert-formats.js 生成。
 * @param {string} src
 * @param {string} out
 * @param {string[]} encodeArgs
 * @param {{timeoutMs?: number, signal?: AbortSignal}} [opts]
 */
export async function convert(src, out, encodeArgs = [], opts = {}) {
  const st = await requireMagick();
  await run(st.bin, [...LIMITS, `${src}[0]`, '-auto-orient', ...encodeArgs, out], opts.timeoutMs, opts.signal);
  return out;
}
