import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
// execFileSync：后面直连下载失败时用 PowerShell Invoke-WebRequest 兜底，
// 以前这里漏了导入，走到兜底分支必抛 ReferenceError（下载永远失败且看不出原因）
import { spawn, execFile, execFileSync } from 'node:child_process';
import sharp from 'sharp';
import { DATA_DIR } from './config.js';
import { httpFetch } from './http.js';
import { KNOWN_ZIP_SHA256 } from './model-fetch.js';
import { catalogItem } from './lib/model-catalog.js';

/**
 * 真·AI 超分：Real-ESRGAN（ncnn + Vulkan 版，免 Python / 免 CUDA）
 * - 运行库按需从 GitHub 下载（约 43MB），解压到 data/ai/realesrgan
 * - 包内自带 5 个模型：realesrgan-x4plus / x4plus-anime / realesr-animevideov3(x2 x3 x4)
 * - 通过子进程调用，解析 stdout 的百分比输出实时回传进度
 */

const AI_DIR = path.join(DATA_DIR, 'ai');
/** 目录常量对外导出：下载中心要按同一份定义做「占用体积 / 删除」统计，不能再抄一遍路径 */
export const RUNTIME_DIR = path.join(AI_DIR, 'realesrgan');
export const CUGAN_DIR = path.join(AI_DIR, 'realcugan');
const TMP_DIR = path.join(AI_DIR, 'tmp');
export const EXE = path.join(RUNTIME_DIR, 'realesrgan-ncnn-vulkan.exe');
export const CUGAN_EXE = path.join(CUGAN_DIR, 'realcugan-ncnn-vulkan.exe');
/** Real-ESRGAN 打包模型目录，社区模型也放这里（exe 用 -n 直接按名字调用） */
export const MODELS_DIR = path.join(RUNTIME_DIR, 'models');

export const RELEASE_URL =
  'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip';
export const CUGAN_RELEASE_URL =
  'https://github.com/nihui/realcugan-ncnn-vulkan/releases/download/20220728/realcugan-ncnn-vulkan-20220728-windows.zip';

/**
 * 社区模型（ESRGAN 架构，ncnn 版）：来源 upscayl/custom-models。
 * 比内置 realesrgan-x4plus 更适合真人照片：涂抹感更少、细节更稳。
 */
export const COMMUNITY_MODELS = [
  {
    id: 'esrgan:4x_NMKD-Siax_200k',
    name: '4x_NMKD-Siax_200k',
    label: 'NMKD-Siax 200k（二次元/插画向）',
    desc: '边缘干净，真人照片不如 4xLSDIR 自然',
    scale: 4,
  },
  {
    id: 'esrgan:RealESRGAN_General_WDN_x4_v3',
    name: 'RealESRGAN_General_WDN_x4_v3',
    label: 'General WDN v3（老款去噪超分）',
    desc: '去噪与超分一体，已被「CUGAN 降噪 + Nomos8kSC」替代',
    scale: 4,
  },
  {
    id: 'esrgan:4x_NMKD-Superscale-SP_178000_G',
    name: '4x_NMKD-Superscale-SP_178000_G',
    label: 'NMKD Superscale SP（老款通用档）',
    desc: '过渡自然但细节偏软，已被 4xNomos8kSC / 4xLSDIR 超越',
    scale: 4,
  },
  {
    id: 'esrgan:4xLSDIRplusC',
    name: '4xLSDIRplusC',
    label: 'LSDIRplusC（细节锐利）',
    desc: '细节重建强',
    scale: 4,
  },
  {
    id: 'esrgan:4xNomos8kSC',
    name: '4xNomos8kSC',
    label: 'Nomos8kSC（锐利）',
    desc: '锐度高，适合再锐化',
    scale: 4,
  },
  {
    id: 'esrgan:4xHFA2k',
    name: '4xHFA2k',
    label: 'HFA2k（平滑）',
    desc: '平滑自然，抑制伪影',
    scale: 4,
  },
  {
    id: 'esrgan:4xLSDIR',
    name: '4xLSDIR',
    label: 'LSDIR（通用细节）',
    desc: '通用 4x，细节保留优于 x4plus，泛化稳定',
    scale: 4,
  },
  {
    id: 'esrgan:4xLSDIRCompactC3',
    name: '4xLSDIRCompactC3',
    label: 'LSDIR Compact C3（轻快锐利）',
    desc: '仅 1.2MB 的轻量网络，速度快、边缘锐利，适合产品与文字',
    scale: 4,
  },
  {
    id: 'esrgan:RealESRGAN_General_x4_v3',
    name: 'RealESRGAN_General_x4_v3',
    label: 'Real-ESRGAN General v3（官方通用）',
    desc: '官方 SRVGGNetCompact，约 2.4MB，速度快、对压缩噪点更稳',
    scale: 4,
  },
];

const COMMUNITY_BASE = 'https://raw.githubusercontent.com/upscayl/custom-models/main/models';
/** 国内直连 GitHub 常失败：先走镜像，再直连，最后由 PowerShell 继承系统代理兜底 */
const GH_MIRRORS = ['https://gh-proxy.com/', 'https://ghproxy.com/', 'https://ghfast.top/'];

export function isCommunityModel(modelId) {
  return COMMUNITY_MODELS.some((m) => m.id === modelId);
}

export function communityModelOf(modelId) {
  return COMMUNITY_MODELS.find((m) => m.id === modelId) || null;
}

/** 可用的 AI 模型（对应包内 models/*.param） */
export const AI_MODELS = [
  {
    id: 'ai-realesrgan-x4plus',
    name: 'realesrgan-x4plus',
    label: 'AI 超分 · 通用照片',
    desc: 'Real-ESRGAN x4plus，真实照片通用超分（×4）',
    maxScale: 4,
    scalable: false,
  },
  {
    id: 'ai-realesrgan-x4plus-anime',
    name: 'realesrgan-x4plus-anime',
    label: 'AI 超分 · 二次元 / 插画',
    desc: 'Real-ESRGAN x4plus-anime，插画、动漫风图像（×4）',
    maxScale: 4,
    scalable: false,
  },
  {
    id: 'ai-realesr-animevideov3',
    name: 'realesr-animevideov3',
    label: 'AI 超分 · 动漫 / 写真（可变倍率）',
    desc: 'realesr-animevideov3，支持 2/3/4 倍，速度最快',
    maxScale: 4,
    scalable: true,
  },
];

export function isAiModel(modelId) {
  return AI_MODELS.some((m) => m.id === modelId || m.name === modelId);
}

export function aiModelOf(modelId) {
  return AI_MODELS.find((m) => m.id === modelId || m.name === modelId) || null;
}

export function runtimeInstalled() {
  return fs.existsSync(EXE);
}

export function cuganInstalled() {
  return fs.existsSync(CUGAN_EXE);
}

/** Real-CUGAN 包内的模型目录名（models-se / models-pro / models-nose，直接放在包根下）
 *  models-se 排最前：只有它同时带 denoise1/2/3 三档权重，降噪流程必须用它；
 *  models-pro 只有 denoise3x，models-nose 根本没有降噪权重。 */
export function listCuganModels() {
  if (!cuganInstalled()) return [];
  try {
    return fs
      .readdirSync(CUGAN_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^models-/.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => (a === 'models-se' ? -1 : b === 'models-se' ? 1 : a.localeCompare(b)));
  } catch {
    return [];
  }
}

/**
 * 合法的 ncnn 模型 bin 都在 1MB 以上（哪怕是 1.2MB 的 Compact 网络）。
 * 镜像挂掉时 gh-proxy 会返回 200 + 一个 2KB 的 HTML 错误页，
 * 旧逻辑只校验「大于 1KB」，于是坏文件被当成模型装好，自动档选中后必然失败。
 */
const MIN_MODEL_BIN = 256 * 1024;

function readHead(file, bytes = 512) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

/** 社区模型是否已安装且文件真的能用（param + 合法 bin） */
export function communityInstalled(name) {
  try {
    const bin = path.join(MODELS_DIR, `${name}.bin`);
    if (fs.statSync(bin).size < MIN_MODEL_BIN) return false;
    // ncnn param 是文本，首行固定魔数 7767517；HTML 错误页过不了这一关
    return /^7767517/.test(readHead(path.join(MODELS_DIR, `${name}.param`), 16).toString('latin1'));
  } catch {
    return false;
  }
}

export function listCommunityModels() {
  return COMMUNITY_MODELS.map((m) => ({
    ...m,
    // 分层只在下载中心那份清单里定义，这里跟着取，避免两处各写一份「谁是推荐」
    tier: catalogItem(m.id)?.tier || 'core',
    installed: communityInstalled(m.name),
  }));
}

/**
 * 下载/安装状态随 job 心跳（app.js 每帧带 aiUp）推给前端。
 * error 不为空表示上一次安装失败（前端据此弹错误而不是「安装完成」）。
 */
/**
 * `target` 记录「正在装的是哪一个」：四个入口共用一份状态，
 * 下载中心要靠它把进度归到正确的那一行（否则点社区模型，运行库那行也在转圈）。
 */
let installState = { downloading: false, progress: 0, message: '', error: '', target: '' };
let lastCheck = { gpu: null, ok: null, error: '' };
let lastCuganCheck = { ok: null, error: '' };

export function aiStatus() {
  return {
    installed: runtimeInstalled(),
    downloading: installState.downloading,
    progress: installState.progress,
    message: installState.message,
    /** 正在装的是哪一项（下载中心按它归属进度） */
    target: installState.target || '',
    // 安装失败原因独立成键：error 一直是自检/显卡错误，两种失败混在一个字段里会互相覆盖
    installError: installState.error || '',
    gpu: lastCheck.gpu,
    usable: lastCheck.ok,
    error: lastCheck.error,
    runtimeDir: RUNTIME_DIR,
    models: AI_MODELS,
    // 新增：社区模型与 Real-CUGAN（两级增强用）
    community: listCommunityModels(),
    cugan: {
      installed: cuganInstalled(),
      usable: lastCuganCheck.ok,
      error: lastCuganCheck.error,
      models: listCuganModels(),
    },
  };
}

/**
 * 删除运行库（下载中心用）。
 * 自检结果必须一起清掉：否则界面会拿上次「可用」的缓存说这个功能还能用。
 */
export async function removeUpscaleRuntime(which = 'realesrgan') {
  if (installState.downloading) throw new Error('正在下载/安装，请稍后再试');
  const dir = which === 'realcugan' ? CUGAN_DIR : RUNTIME_DIR;
  await fsp.rm(dir, { recursive: true, force: true });
  if (which === 'realcugan') lastCuganCheck = { ok: null, error: '' };
  else lastCheck = { gpu: null, ok: null, error: '' };
  return aiStatus();
}

/** 删除单个社区模型（.param + .bin） */
export async function removeCommunityModel(modelId) {
  const model = communityModelOf(modelId);
  if (!model) throw new Error('未知的模型');
  if (installState.downloading && installState.target === modelId) throw new Error('该模型正在下载，请先取消');
  await fsp.rm(path.join(MODELS_DIR, `${model.name}.param`), { force: true });
  await fsp.rm(path.join(MODELS_DIR, `${model.name}.bin`), { force: true });
  return aiStatus();
}

/** 安装一个社区模型（param + bin，各几 MB）；进度写 installState，随 job 心跳推给前端 */
export async function installCommunityModel(modelId) {
  const model = communityModelOf(modelId);
  if (!model) throw new Error('未知的模型');
  if (!runtimeInstalled()) throw new Error('请先安装 AI 超分运行库');
  await fsp.mkdir(MODELS_DIR, { recursive: true });
  installState = {
    downloading: true,
    progress: 0,
    message: `准备下载 ${model.label}…`,
    error: '',
    target: model.id,
  };
  try {
    installState.message = `下载 ${model.name}.param…`;
    await downloadFile(`${COMMUNITY_BASE}/${model.name}.param`, path.join(MODELS_DIR, `${model.name}.param`));
    installState.progress = 50;
    installState.message = `下载 ${model.name}.bin…（几 MB，稍候）`;
    await downloadFile(`${COMMUNITY_BASE}/${model.name}.bin`, path.join(MODELS_DIR, `${model.name}.bin`));
    installState = { downloading: false, progress: 100, message: `${model.label} 安装完成`, error: '' };
    return { ok: true, model: { ...model, installed: communityInstalled(model.name) } };
  } catch (err) {
    installState = { downloading: false, progress: 0, message: `安装失败：${err.message || err}`, error: String(err.message || err) };
    throw err;
  }
}

/**
 * 后台安装社区模型：立刻返回，进度/结果走 job 心跳（前端订阅 job 事件的 aiUp 帧）。
 * 以前接口同步等整个下载，期间按钮毫无反馈，用户以为点了没反应。
 */
export function startCommunityInstall(modelId) {
  const model = communityModelOf(modelId);
  if (!model) return { ok: false, error: '未知的模型' };
  if (!runtimeInstalled()) return { ok: false, error: '请先安装 AI 超分运行库' };
  if (installState.downloading) return { ok: true, busy: true, ...aiStatus() };
  // 先同步置「下载中」再起后台任务：否则响应里 downloading 还是 false，
  // 前端第一帧看不到「下载中」，进度条要等下一次心跳才出现
  installState = {
    downloading: true,
    progress: 0,
    message: `准备下载 ${model.label}…`,
    error: '',
    target: model.id,
  };
  installCommunityModel(modelId).catch((err) =>
    console.error('[ai] 社区模型安装失败', model.label, err?.message || err)
  );
  return { ok: true, ...aiStatus() };
}

/** 安装 Real-CUGAN 运行库（两级增强的降噪前置引擎） */
export async function installCuganRuntime() {
  if (installState.downloading) throw new Error('正在下载中，请稍候');
  installState = {
    downloading: true,
    progress: 0,
    message: '准备下载 Real-CUGAN…',
    error: '',
    target: 'upscale:realcugan',
  };
  try {
    await fsp.mkdir(TMP_DIR, { recursive: true });
    const zip = path.join(TMP_DIR, 'realcugan.zip');
    await download(CUGAN_RELEASE_URL, zip, (p, bytes) => {
      if (p == null) {
        // 拿不到总体积：只报已下载体积，不编百分比（progress = -1 表示未知）
        installState.progress = -1;
        installState.message = `下载中（已下载 ${(Number(bytes || 0) / 1048576).toFixed(1)} MB）`;
        return;
      }
      installState.progress = Math.round(p * 88);
      installState.message = `下载中 ${installState.progress}%`;
    });
    installState.progress = 90;
    installState.message = '解压中…';
    const outDir = path.join(TMP_DIR, 'cugan-extract');
    await fsp.rm(outDir, { recursive: true, force: true });
    await extractZip(zip, outDir);
    const root = findRuntimeRoot(outDir, 'realcugan-ncnn-vulkan.exe');
    if (!root) throw new Error('包内未找到 realcugan-ncnn-vulkan.exe');
    installState.progress = 95;
    installState.message = '安装中…';
    await fsp.rm(CUGAN_DIR, { recursive: true, force: true });
    await fsp.mkdir(path.dirname(CUGAN_DIR), { recursive: true });
    await fsp.rename(root, CUGAN_DIR);
    await writeSidecar(CUGAN_EXE);
    installState.message = '自检中…';
    await cuganSelfTest();
    installState = { downloading: false, progress: 100, message: 'Real-CUGAN 安装完成', error: '' };
    return aiStatus().cugan;
  } catch (err) {
    installState = {
      downloading: false,
      progress: 0,
      message: `安装失败：${err.message || err}`,
      error: String(err.message || err),
    };
    throw err;
  } finally {
    await fsp.rm(TMP_DIR, { recursive: true, force: true }).catch(() => {});
  }
}

export async function cuganSelfTest() {
  if (!cuganInstalled()) {
    lastCuganCheck = { ok: false, error: 'Real-CUGAN 未安装' };
    return lastCuganCheck;
  }
  const models = listCuganModels();
  if (!models.length) {
    lastCuganCheck = { ok: false, error: '包内未找到模型目录' };
    return lastCuganCheck;
  }
  const dir = path.join(TMP_DIR, 'cugan-selftest');
  await fsp.mkdir(dir, { recursive: true });
  const input = path.join(dir, 'in.png');
  const output = path.join(dir, 'out.png');
  try {
    await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 120, g: 60, b: 160 } } })
      .png()
      .toFile(input);
    await runUpscale({ engine: 'realcugan', inputPath: input, outputPath: output, modelName: models[0], scale: 2, denoise: 1 });
    if (!fs.existsSync(output)) throw new Error('自检未生成输出文件');
    lastCuganCheck = { ok: true, error: '' };
  } catch (err) {
    lastCuganCheck = { ok: false, error: String(err.message || err).slice(0, 300) };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return lastCuganCheck;
}

/* ------------------------------- 下载 / 解压 ------------------------------- */

/**
 * 包体大小的兜底估算（仅用于 PowerShell 回退下载时的进度条）。
 * 以前两个包共用一个 45.5MB 的常量：两个包实际体积并不相同，
 * 进度条会一直停在错误的百分比直到装完，看起来像卡死。
 * 现在优先用远端 Content-Length（真实值），这里只作为离线/未知时的兜底；
 * 数值取自 2026-11-09 固化管理清单时实测的官方包字节数。
 */
export const ZIP_SIZE_HINT = {
  [RELEASE_URL]: 45_474_481,
  [CUGAN_RELEASE_URL]: 45_977_449,
};

/** 通过 HEAD 请求拿真实体积；拿不到就回落到内置估算 */
async function remoteSize(url) {
  try {
    const res = await httpFetch(url, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
    const len = Number(res.headers.get('content-length') || 0);
    if (res.ok && len > 1_000_000) return len;
  } catch {
    /* 离线 / 镜像不支持 HEAD：用兜底值 */
  }
  return ZIP_SIZE_HINT[url] || 0;
}

/**
 * 下载完整性校验（sha256）：
 * - KNOWN_ZIP_SHA256 来自随包只读清单 server/model-pins.json（打包进 asar，运行时改不了）；
 *   官方 release（2022 年）未提供 digest，用 `npm run pin-models -- <zip> <URL>` 核对后固化。
 * - sidecar（<dest>.sha256）：清单没条目时只做「与上次下载一致」的自洽检查，
 *   不能算可信校验；清单有条目时清单优先，sidecar 无法覆盖。
 * - PK 签名快检：zip 前两字节必须是 'PK'，防半截文件直接进解压。
 */

function sha256File(p) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(p)
      .on('data', (d) => hash.update(d))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function readSidecar(dest) {
  try {
    const hex = (await fsp.readFile(`${dest}.sha256`, 'utf8')).trim();
    return /^[0-9a-f]{64}$/i.test(hex) ? hex.toLowerCase() : '';
  } catch {
    return '';
  }
}

/** 安装完成后给运行库/权重写一份 sha256 旁注，供运行前复核 */
async function writeSidecar(file) {
  try {
    const h = await sha256File(file);
    await fsp.writeFile(`${file}.sha256`, `${h}\n`, 'utf8');
  } catch {
    /* 旁注失败不阻断安装 */
  }
}

/** 运行前复核：体积异常或哈希不匹配（被替换/损坏）都判为不可用 */
async function verifyBinary(file) {
  try {
    const st = await fsp.stat(file);
    if (st.size < 1024 * 1024) return { ok: false, reason: '体积异常（可能损坏）' };
    const expect = await readSidecar(file);
    if (!expect) return { ok: true, reason: '' };
    const digest = await sha256File(file);
    return digest === expect ? { ok: true, reason: '' } : { ok: false, reason: '哈希不匹配（可能损坏或被替换）' };
  } catch {
    return { ok: false, reason: '无法读取运行库' };
  }
}

/** 下载完成统一校验：体积 → zip 签名 → sha256（内置清单/sidecar），通过后写 sidecar */
async function verifyDownloaded(dest, url) {
  const size = fs.statSync(dest).size;
  if (size < 1024) {
    await fsp.rm(dest, { force: true }).catch(() => {});
    throw new Error('下载文件过小，疑似不完整');
  }
  // 镜像失败时常见「HTTP 200 + HTML 错误页」：必须当成下载失败，换下一个源
  const head = readHead(dest, 512);
  const sniff = head.toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (sniff.startsWith('<!doctype') || sniff.startsWith('<html')) {
    await fsp.rm(dest, { force: true }).catch(() => {});
    throw new Error('下载到的是网页而不是模型文件（镜像错误页）');
  }
  const ext = path.extname(new URL(url).pathname).toLowerCase();
  if (ext === '.bin' && size < MIN_MODEL_BIN) {
    await fsp.rm(dest, { force: true }).catch(() => {});
    throw new Error(`模型 bin 只有 ${Math.round(size / 1024)}KB，明显不完整`);
  }
  if (ext === '.param' && !/^7767517/.test(head.toString('latin1'))) {
    await fsp.rm(dest, { force: true }).catch(() => {});
    throw new Error('param 不是有效的 ncnn 模型（文件头不符）');
  }
  if (url.endsWith('.zip')) {
    const fd = await fsp.open(dest, 'r');
    try {
      const { buffer } = await fd.read(Buffer.alloc(2), 0, 2, 0);
      if (buffer.toString('latin1') !== 'PK') {
        await fsp.rm(dest, { force: true }).catch(() => {});
        throw new Error('不是有效的 zip 包（签名不符），可能被镜像替换或下载中断');
      }
    } finally {
      await fd.close().catch(() => {});
    }
  }
  const digest = await sha256File(dest);
  const pinned = KNOWN_ZIP_SHA256[url];
  const expect = pinned || (await readSidecar(dest));
  if (expect && digest !== expect.toLowerCase()) {
    await fsp.rm(dest, { force: true }).catch(() => {});
    throw new Error(
      pinned
        ? 'sha256 与随包可信清单不一致：安装包可能被替换，已删除'
        : 'sha256 校验失败：文件损坏或来源异常，已删除'
    );
  }
  await fsp.writeFile(`${dest}.sha256`, `${digest}\n`, 'utf8').catch(() => {});
}

/** 直连下载（Node fetch，能拿到精确进度，但不走系统代理） */
async function downloadDirect(url, dest, onProgress) {
  const res = await httpFetch(url, {});
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length') || 0);
  const file = fs.createWriteStream(dest);
  const reader = res.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      await new Promise((resolve, reject) => file.write(Buffer.from(value), (e) => (e ? reject(e) : resolve())));
      if (total) onProgress(Math.min(0.99, received / total));
    }
  } finally {
    await new Promise((r) => file.end(r));
  }
  if (total && received < total * 0.98) throw new Error('下载不完整，请重试');
}

/**
 * 回退下载：走 PowerShell 的 Invoke-WebRequest（继承系统代理，国内环境通常更通）。
 * 无法拿到实时进度，改为轮询已写入文件的体积来估算。
 */
function downloadViaPowerShell(url, dest, onProgress, expectedBytes = 0) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -Uri '${url}' -OutFile '${dest}' -UseBasicParsing`,
      ],
      { windowsHide: true }
    );
    let err = '';
    child.stderr?.on('data', (d) => {
      err += String(d);
    });
    const tick = setInterval(() => {
      try {
        const size = fs.statSync(dest).size;
        // 不知道总体积时只报「已下载体积」（p = null），绝不按固定总大小编百分比
        if (expectedBytes > 0) onProgress(Math.min(0.95, size / expectedBytes), size);
        else onProgress(null, size);
      } catch {
        /* 还没开始写 */
      }
    }, 500);
    child.on('error', (e) => {
      clearInterval(tick);
      reject(new Error(`无法调用 PowerShell：${e.message}`));
    });
    child.on('close', (code) => {
      clearInterval(tick);
      const size = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
      // 门槛按真实体积推算：写死 10MB 会把约 9MB 的 Real-CUGAN 包判成失败
      const minSize = expectedBytes > 0 ? Math.floor(expectedBytes * 0.8) : 1_000_000;
      if (code === 0 && size >= minSize) resolve();
      else reject(new Error(`系统代理下载失败（退出码 ${code}，${size} 字节）${err.slice(0, 200)}`));
    });
  });
}

async function download(url, dest, onProgress) {
  await fsp.rm(dest, { force: true });
  const errors = [];
  // 真实体积（HEAD）优先：PowerShell 回退路径只能靠它算百分比
  const expectedBytes = await remoteSize(url);
  // 1) GitHub 镜像（国内可直接访问）
  for (const mirror of GH_MIRRORS) {
    try {
      await downloadDirect(mirror + url, dest, onProgress);
      await verifyDownloaded(dest, url);
      return;
    } catch (e) {
      errors.push(`镜像 ${mirror}：${e.message}`);
    }
  }
  // 2) 直连
  try {
    await downloadDirect(url, dest, onProgress);
    await verifyDownloaded(dest, url);
    return;
  } catch (e) {
    errors.push(`直连：${e.message}`);
  }
  // 3) PowerShell 继承系统代理
  try {
    await downloadViaPowerShell(url, dest, onProgress, expectedBytes);
    await verifyDownloaded(dest, url);
    return;
  } catch (e) {
    errors.push(`系统代理：${e.message}`);
  }
  throw new Error(`下载失败：${errors.join('；').slice(0, 300)}`);
}

/** 小文件（模型 param/bin）：镜像优先，失败再由系统代理兜底 */
async function downloadFile(url, dest) {
  await fsp.rm(dest, { force: true });
  const errors = [];
  for (const mirror of GH_MIRRORS) {
    try {
      const res = await httpFetch(mirror + url, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await fsp.writeFile(dest, Buffer.from(await res.arrayBuffer()));
      await verifyDownloaded(dest, url);
      return;
    } catch (e) {
      errors.push(`${mirror}：${e.message}`);
    }
  }
  try {
    const res = await httpFetch(url, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await fsp.writeFile(dest, Buffer.from(await res.arrayBuffer()));
    await verifyDownloaded(dest, url);
    return;
  } catch (e) {
    errors.push(`直连：${e.message}`);
  }
  try {
    execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -Uri '${url}' -OutFile '${dest}' -UseBasicParsing`,
      ],
      { windowsHide: true, timeout: 120000 }
    );
    if (fs.existsSync(dest) && fs.statSync(dest).size > 1024) {
      await verifyDownloaded(dest, url);
      return;
    }
    throw new Error('系统代理下载为空');
  } catch (e) {
    errors.push(`系统代理：${e.message}`);
  }
  throw new Error(`下载失败：${errors.join('；').slice(0, 300)}`);
}

/** 用 PowerShell 解压（Windows 自带，无需额外依赖） */
function extractZip(zip, dest) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`],
      { windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err) => (err ? reject(new Error(`解压失败：${err.message}`)) : resolve())
    );
  });
}

function findRuntimeRoot(dir, exeName = 'realesrgan-ncnn-vulkan.exe') {
  if (fs.existsSync(path.join(dir, exeName))) return dir;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const found = findRuntimeRoot(path.join(dir, entry.name), exeName);
      if (found) return found;
    }
  }
  return null;
}

export async function installRuntime() {
  if (installState.downloading) throw new Error('正在下载中，请稍候');
  installState = {
    downloading: true,
    progress: 0,
    message: '准备下载…',
    error: '',
    target: 'upscale:realesrgan',
  };
  try {
    await fsp.mkdir(TMP_DIR, { recursive: true });
    const zip = path.join(TMP_DIR, 'realesrgan.zip');
    await download(RELEASE_URL, zip, (p, bytes) => {
      if (p == null) {
        installState.progress = -1;
        installState.message = `下载中（已下载 ${(Number(bytes || 0) / 1048576).toFixed(1)} MB）`;
        return;
      }
      installState.progress = Math.round(p * 88);
      installState.message = `下载中 ${installState.progress}%`;
    });

    installState.progress = 90;
    installState.message = '解压中…';
    const outDir = path.join(TMP_DIR, 'extract');
    await fsp.rm(outDir, { recursive: true, force: true });
    await extractZip(zip, outDir);

    const root = findRuntimeRoot(outDir);
    if (!root) throw new Error('包内未找到 realesrgan-ncnn-vulkan.exe');

    installState.progress = 95;
    installState.message = '安装中…';
    await fsp.rm(RUNTIME_DIR, { recursive: true, force: true });
    await fsp.mkdir(path.dirname(RUNTIME_DIR), { recursive: true });
    await fsp.rename(root, RUNTIME_DIR);
    await writeSidecar(EXE);

    installState.message = '自检中…';
    await selfTest();

    installState = { downloading: false, progress: 100, message: '安装完成', error: '' };
    return aiStatus();
  } catch (err) {
    installState = {
      downloading: false,
      progress: 0,
      message: `安装失败：${err.message || err}`,
      error: String(err.message || err),
    };
    throw err;
  } finally {
    await fsp.rm(TMP_DIR, { recursive: true, force: true }).catch(() => {});
  }
}

/* --------------------------------- 运行 --------------------------------- */

export const GPU_RE = /\[(\d+)\s+(.+?)\]\s/;

/** 自检：跑一张 64×64 合成图，确认 Vulkan 可用并记录显卡名 */
export async function selfTest() {
  if (!runtimeInstalled()) {
    lastCheck = { gpu: null, ok: false, error: '运行库未安装' };
    return lastCheck;
  }
  const dir = path.join(TMP_DIR, 'selftest');
  await fsp.mkdir(dir, { recursive: true });
  const input = path.join(dir, 'in.png');
  const output = path.join(dir, 'out.png');
  try {
    await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 120, g: 60, b: 160 } },
    })
      .png()
      .toFile(input);
    const { output: log } = await runUpscale({ inputPath: input, outputPath: output, modelName: 'realesrgan-x4plus' });
    if (!fs.existsSync(output)) throw new Error('自检未生成输出文件');
    const gpu = GPU_RE.exec(log)?.[2] || null;
    lastCheck = { gpu, ok: true, error: '' };
  } catch (err) {
    lastCheck = { gpu: null, ok: false, error: String(err.message || err).slice(0, 300) };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return lastCheck;
}

/**
 * 调用 Real-ESRGAN 放大单张图片。
 * onProgress 会收到 0~1 的进度（解析 exe 的百分比输出）。
 */
export function runUpscale({
  inputPath,
  outputPath,
  modelName,
  scale = 4,
  tile = 0,
  onProgress,
  engine = 'realesrgan',
  denoise = 0,
  conservative = false,
}) {
  const useCugan = engine === 'realcugan';
  const exe = useCugan ? CUGAN_EXE : EXE;
  if (!fs.existsSync(exe)) {
    return Promise.reject(
      new Error(
        useCugan
          ? 'Real-CUGAN 运行库未安装，请先到「设置 → 画质增强」下载'
          : 'AI 运行库未安装，请先到「设置 → 画质增强」下载'
      )
    );
  }
  // 运行前复核：运行库损坏或被替换时删掉并明确报错，引导重新下载，
  // 而不是带着坏文件跑出奇怪的结果。
  return verifyBinary(exe).then((binCheck) => {
    if (!binCheck.ok) {
      return fsp.rm(exe, { force: true }).then(() => {
        throw new Error(`AI 运行库${useCugan ? '（Real-CUGAN）' : ''}${binCheck.reason}，已删除并请重新下载`);
      });
    }
    return new Promise((resolve, reject) => {
      const cwd = useCugan ? CUGAN_DIR : RUNTIME_DIR;
      // 两个程序的参数语义完全不同，不能共用一份：
      // - realesrgan：`-n` 是模型名，`-s` 是放大倍率；
      // - realcugan：`-m` 是模型目录，`-n` 是降噪等级（-1 表示不降噪），`-c` 是 syncgap（默认 3）。
      //   以前按 realesrgan 的语义传 `-n <目录名> -d <等级> -c`，CUGAN 直接以退出码 1 结束，
      //   而列表又把模型目录找错（找了不存在的 models/），于是两级降噪从来没真正跑过。
      // 另外目录里的降噪档位不是都齐：models-pro 只有 denoise3x，models-nose 完全没有，
      // 指定的档位权重不存在时 CUGAN 会直接崩（0xC0000409），所以这里按文件存在性回落到不降噪。
      const cuganDenoise = (() => {
        const want = Number.isFinite(denoise) && denoise > 0 ? Math.min(3, Math.round(denoise)) : -1;
        if (want < 0) return -1;
        const file = path.join(CUGAN_DIR, modelName, `up${scale}x-denoise${want}x.param`);
        return fs.existsSync(file) ? want : -1;
      })();
      const args = useCugan
        ? [
            '-i', inputPath,
            '-o', outputPath,
            '-m', modelName,
            '-s', String(scale),
            '-n', String(cuganDenoise),
            // syncgap 越大块间越一致：保守修复用 3（官方默认），普通调用 2 换一点速度
            '-c', conservative ? '3' : '2',
          ]
        : ['-i', inputPath, '-o', outputPath, '-n', modelName, '-s', String(scale)];
      if (tile) args.push('-t', String(tile));
    const child = spawn(exe, args, { cwd, windowsHide: true });
    let out = '';
    let err = '';
    // 进度百分比走 stderr，且用 \r 原地刷新，取每段里最后一个百分比即为当前进度
    const scanProgress = (s) => {
      const m = [...s.matchAll(/(\d+(?:\.\d+)?)%/g)];
      if (m.length && onProgress) onProgress(Math.min(1, Number(m[m.length - 1][1]) / 100));
    };
    child.stdout?.on('data', (d) => {
      const s = String(d);
      out += s;
      scanProgress(s);
    });
    child.stderr?.on('data', (d) => {
      const s = String(d);
      err += s;
      scanProgress(s);
    });
    child.on('error', (e) => reject(new Error(`无法启动 AI 程序：${e.message}`)));
    child.on('close', (code) => {
      if (code === 0 && fs.existsSync(outputPath)) {
        resolve({ output: out + err });
      } else {
        reject(new Error(`AI 超分失败（退出码 ${code}）：${(err || out).slice(-300) || '无输出'}`));
      }
    });
    });
  });
}

