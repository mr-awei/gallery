/**
 * 第二档超分：Transformer 系（Swin2SR，SwinIR 的后续工作）。
 * 走 transformers.js（项目已装，底层 ONNX Runtime），模型来自 HuggingFace。
 * 定位「高画质（慢）」：细节重建比 ESRGAN/CUGAN 更自然，但 CPU 上单张约十秒级。
 */
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import sharp from 'sharp';
import { MODEL_CACHE_DIR } from './config.js';
import { withDevicePreference } from './lib/onnx-device.js';

function abortError() {
  const e = new Error('已取消');
  e.name = 'AbortError';
  return e;
}
function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}
function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      }
    );
  });
}

/**
 * 懒加载 @huggingface/transformers。
 *
 * 为什么不在顶层 import：ESM 顶层 import 在模块加载时立即执行，会触发 onnxruntime-node
 * 的原生二进制链式加载（onnxruntime_binding.node → onnxruntime.dll → DirectML.dll）。
 * 用户机器缺 VC++ Runtime 或杀毒软件拦截 DLL 时，异常在 ESM import 层面抛出，整个
 * app.js 加载失败 → 服务进程直接崩溃 → 主进程弹「本服务没能启动」。
 * 动态 import 是运行时行为，可以被 try-catch 捕获；只有真正用到 SR 功能时才加载。
 */
let transformersPromise = null;
async function getTransformers() {
  if (!transformersPromise) {
    transformersPromise = (async () => {
      const mod = await import('@huggingface/transformers');
      mod.env.cacheDir = MODEL_CACHE_DIR;
      mod.env.allowLocalModels = false;
      mod.env.remoteHost = process.env.CLIP_HUB_HOST || 'https://hf-mirror.com';
      return mod;
    })();
  }
  return transformersPromise;
}

/** 可用模型（x2/x4；48/64 为训练窗口大小） */
export const SR_MODELS = [
  {
    id: 'onnx:swin2SR-compressed-sr-x4-48',
    repo: 'Xenova/swin2SR-compressed-sr-x4-48',
    label: 'Swin2SR · 压缩修复 x4',
    desc: '专治 JPEG 压缩噪点/模糊，网络图首选',
    scale: 4,
  },
  {
    id: 'onnx:swin2SR-realworld-sr-x4-64-bsrgan-psnr',
    repo: 'Xenova/swin2SR-realworld-sr-x4-64-bsrgan-psnr',
    label: 'Swin2SR · 真实世界 x4',
    desc: '真实照片通用，细节重建强',
    scale: 4,
  },
  {
    id: 'onnx:swin2SR-classical-sr-x2-64',
    repo: 'Xenova/swin2SR-classical-sr-x2-64',
    label: 'Swin2SR · 经典 x2',
    desc: '干净素材 2 倍放大，质量最稳',
    scale: 2,
  },
  {
    id: 'onnx:swin2SR-classical-sr-x4-64',
    repo: 'Xenova/swin2SR-classical-sr-x4-64',
    label: 'Swin2SR · 经典 x4',
    desc: '干净素材（无损图/截图）4 倍放大，纹理最自然',
    scale: 4,
  },
  {
    id: 'onnx:swin2SR-lightweight-x2-64',
    repo: 'Xenova/swin2SR-lightweight-x2-64',
    label: 'Swin2SR · 轻量 x2（较快）',
    desc: '体积最小、速度最快的一档',
    scale: 2,
  },
];

/**
 * 分块推理参数。
 *
 * 为什么要分块：Swin2SR 的整图推理显存/内存随像素量平方级增长，
 * 旧实现超过 70 万像素就先把图缩小再放大 —— 相当于「先毁掉细节再超分」，
 * 用户看到的就是「放大了但没变清楚」。分块后不再需要缩图，大图也能保留原始信息。
 *
 * 块边长取 64 的整数倍（Swin2SR 的窗口大小）：这样内部不需要补齐，
 * 输出尺寸与输入严格成整数倍，拼接不会错位。
 * 重叠区用线性权重羽化，消除块与块之间的接缝。
 */
const TILE = 320;
const TILE_OVERLAP = 32;
/** 输出像素上限：超过就先把输入等比缩小。只防内存爆掉，不再用 70 万这种低得离谱的门槛 */
const MAX_OUTPUT_PIXELS = 24_000_000;

export function srModelOf(modelId) {
  return SR_MODELS.find((m) => m.id === modelId) || null;
}

const pipes = new Map(); // repo -> pipeline
const state = { loading: '', progress: 0, message: '', error: '' };

/** 下载中心用：模型在 HF 缓存里的落地目录（同一份拼法，别另抄） */
export function srCacheDir(modelId) {
  const m = srModelOf(modelId);
  return m ? path.join(MODEL_CACHE_DIR, m.repo) : '';
}

/** 删除权重并释放已加载的 pipeline（Windows 上句柄不放就删不掉） */
export async function removeSrModel(modelId) {
  const m = srModelOf(modelId);
  if (!m) throw new Error('未知的模型');
  if (state.loading === modelId) throw new Error('该模型正在加载/下载，请稍后再试');
  const pipe = pipes.get(m.repo);
  if (pipe) {
    pipes.delete(m.repo);
    try {
      await pipe.dispose?.();
    } catch {
      /* 老版本没有 dispose；文件删不动时下面的报错会如实反馈 */
    }
  }
  await fsp.rm(path.join(MODEL_CACHE_DIR, m.repo), { recursive: true, force: true });
  return srStatus();
}

/** 模型是否已下载到本地缓存（避免 UI 显示不确定状态）。.onnx 太小视为半截损坏文件 */
function modelCached(repo) {
  try {
    const dir = path.join(MODEL_CACHE_DIR, repo);
    if (!fs.existsSync(dir)) return false;
    return fs
      .readdirSync(dir, { recursive: true })
      .some((f) => {
        const name = String(f);
        if (!name.endsWith('.onnx')) return false;
        try {
          return fs.statSync(path.join(dir, name)).size > 512 * 1024;
        } catch {
          return false;
        }
      });
  } catch {
    return false;
  }
}

/**
 * 运行库可用性：**懒探针**，不启动时就碰 onnxruntime。
 * 以前在启动阶段（或 SR 功能第一次被请求时）立刻 `require('onnxruntime-node')` ——
 * 用户机器缺 VC++ Runtime 或杀毒软件拦截 DLL 时，这个同步 require 会让整个服务
 * 进程崩溃。现在缓存占位状态，真正调用 SR 时才探针；前端查询状态看到 ok: true 只是
 * 「还没试」，不代表一定能用。
 */
let runtimeProbed = false;
let runtimeCache = { ok: true, lazy: true };
export function srRuntimeStatus() {
  if (!runtimeProbed) return runtimeCache;
  return runtimeCache;
}

/** 真正跑推理前的强制探针（失败会 reject，上层 catch 住后 SR 功能显示不可用） */
async function ensureRuntime() {
  if (runtimeProbed) return runtimeCache;
  runtimeProbed = true;
  // ESM 里没有全局 require：必须用 createRequire 才能同步探测原生模块。
  // 以前这里直接写 require(...)，Node 会判定模块格式歧义并抛错，SR 永远起不来。
  const req = createRequire(import.meta.url);
  try {
    const ort = req('onnxruntime-node');
    runtimeCache = { ok: true, version: String(ort?.env?.versions?.onnx || ort?.version || 'ok') };
  } catch (err) {
    runtimeCache = { ok: false, error: err?.message || String(err) };
  }
  return runtimeCache;
}

export function srStatus() {
  const runtime = srRuntimeStatus();
  return {
    loading: state.loading,
    progress: state.progress,
    message: state.message,
    error: state.error,
    runtime,
    models: SR_MODELS.map((m) => ({
      ...m,
      downloaded: modelCached(m.repo),
      loaded: pipes.has(m.repo),
      // 运行库不可用时不能标成可用，否则用户点下去才看到一串原生模块报错
      available: runtime.ok,
      unavailableReason: runtime.ok ? '' : runtime.error,
    })),
  };
}

/**
 * 后台加载 / 预热：立刻返回，进度走 job 心跳（sr 帧）。
 * 以前接口同步等整个下载（几百 MB），前端 20s 超时弹「请求超时」，
 * 用户以为失败了，其实下载还在后台继续——提示与事实相反，比没有提示更糟。
 */
export function startSrLoad(modelId) {
  const model = srModelOf(modelId);
  if (!model) return { ok: false, error: '未知的超分模型' };
  if (pipes.has(model.repo)) return { ok: true, ...srStatus() };
  if (state.loading) return { ok: true, busy: true, ...srStatus() };
  // 先同步置「加载中」：保证响应第一帧就带 loading，前端立刻进进度显示
  state.loading = model.repo;
  state.progress = 0;
  state.message = '准备下载…';
  state.error = '';
  loadSrModel(modelId).catch((err) =>
    console.error('[sr] 模型下载失败', model.repo, err?.message || err, err?.cause?.code || '')
  );
  return { ok: true, ...srStatus() };
}

/** 加载 / 预热某个模型（首次会下载，带进度） */
export async function loadSrModel(modelId) {
  const model = srModelOf(modelId);
  if (!model) throw new Error('未知的超分模型');
  if (pipes.has(model.repo)) return srStatus();
  // 启动时不碰 onnxruntime，真正加载模型前才探针（缺 VC++ Runtime 的机器在这里被 catch）
  const rt = await ensureRuntime();
  if (!rt.ok) throw new Error(`onnxruntime 不可用：${rt.error}`);
  state.loading = model.repo;
  state.progress = 0;
  state.message = '准备下载…';
  state.error = '';
  try {
    // transformers 也懒加载：只在真正用到时才触发 native 依赖链
    const { pipeline: tfPipeline } = await getTransformers();
    // Swin2SR 是这一档最慢的环节，能从 CPU 挪到显卡就挪（DirectML / CUDA，失败自动回退）
    const pipe = await withDevicePreference(
      (device) =>
        tfPipeline('image-to-image', model.repo, {
          device,
          progress_callback: (p) => {
            if (typeof p?.progress === 'number') {
              state.progress = Math.min(100, Math.round(p.progress));
              state.message = p.file ? `下载中 ${state.progress}%（${p.file}）` : `下载中 ${state.progress}%`;
            }
          },
        }),
      `Swin2SR ${model.repo}`
    );
    pipes.set(model.repo, pipe);
    state.message = '已就绪';
  } catch (err) {
    state.error = String(err?.message || err).slice(0, 300);
    throw err;
  } finally {
    state.loading = '';
    state.progress = 100;
  }
  return srStatus();
}

/**
 * 分块规划（纯函数，便于单测）：返回每块的源坐标、尺寸与输出尺寸。
 * 块内尺寸固定（边缘块也是 tile 大小，最后一列/行贴齐右/下边），
 * 这样每块输入都是 64 的整数倍，不需要依赖处理器补齐。
 *
 * @param {number} w 源宽
 * @param {number} h 源高
 * @param {number} scale 放大倍数
 * @param {{tile?:number, overlap?:number}} [opts]
 */
export function planSrTiles(w, h, scale, { tile = TILE, overlap = TILE_OVERLAP } = {}) {
  const outW = Math.max(1, Math.round(w * scale));
  const outH = Math.max(1, Math.round(h * scale));
  if (!(w > 0) || !(h > 0)) return { outW, outH, tiles: [], scale, single: true };
  const tw = Math.min(tile, w);
  const th = Math.min(tile, h);
  const single = w <= tile && h <= tile;
  const starts = (total, size, step) => {
    if (size >= total) return [0];
    const out = [0];
    // 留出至少 25% 重叠，避免最后一块与上一块几乎完全重合（白算一次）
    for (let p = step; p + size < total; p += step) out.push(p);
    const last = total - size;
    if (out[out.length - 1] !== last) out.push(last);
    return out;
  };
  const xs = single ? [0] : starts(w, tw, Math.max(1, tile - overlap));
  const ys = single ? [0] : starts(h, th, Math.max(1, tile - overlap));
  const tiles = [];
  for (const y of ys) for (const x of xs) tiles.push({ x, y, w: tw, h: th });
  return { outW, outH, tiles, scale, single };
}

/**
 * 用 Transformer 模型超分一张图，输出 PNG 到 outputPath。
 *
 * 分块 + 羽化拼接：每块单独推理后按「到块边缘的距离」线性加权写回输出缓冲，
 * 重叠区两块权重互补（和为 1），接缝因此不可见。
 * 旧实现整图推理，大图只能先缩小 —— 这次改成不缩图（只按输出像素上限兜底）。
 *
 * onProgress(p, info)：分块后每块结束都能报真实进度；
 * 单块大图仍报 indeterminate，不给假百分比。
 */
export async function runSr({ repo, inputPath, outputPath, onProgress, signal }) {
  throwIfAborted(signal);
  let pipe = pipes.get(repo);
  const model = SR_MODELS.find((m) => m.repo === repo);
  if (!pipe) {
    await raceAbort(loadSrModel(model ? model.id : SR_MODELS[0].id), signal);
    throwIfAborted(signal);
    pipe = pipes.get(repo);
  }
  const scale = Math.max(1, Number(model?.scale) || 4);
  const meta = await sharp(inputPath, { failOn: 'none' }).metadata();
  const w0 = meta.width || 0;
  const h0 = meta.height || 0;
  if (!w0 || !h0) throw new Error('无法读取图片尺寸');

  let src = inputPath;
  let tmpDown = null;
  // 只按「输出像素」兜底：24MP 输出约 72MB，再大就先把输入等比缩小
  const outPixels = w0 * h0 * scale * scale;
  if (outPixels > MAX_OUTPUT_PIXELS) {
    const k = Math.sqrt(MAX_OUTPUT_PIXELS / outPixels);
    tmpDown = `${inputPath}.sr-in.png`;
    await sharp(inputPath, { failOn: 'none' })
      .resize(Math.max(64, Math.round(w0 * k)), Math.max(64, Math.round(h0 * k)), { kernel: 'lanczos3' })
      .png()
      .toFile(tmpDown);
    src = tmpDown;
  }
  try {
    const sm = await sharp(src, { failOn: 'none' }).metadata();
    const W = sm.width || 0;
    const H = sm.height || 0;
    const plan = planSrTiles(W, H, scale);
    if (!plan.tiles.length) throw new Error('无法规划分块');

    onProgress?.(0, { phase: 'prepare', tiles: plan.tiles.length });
    const out = Buffer.alloc(plan.outW * plan.outH * 3);
    const weights = new Uint8Array(plan.outW * plan.outH);
    const ov = Math.max(1, TILE_OVERLAP * scale);

    for (let i = 0; i < plan.tiles.length; i++) {
      throwIfAborted(signal);
      const t = plan.tiles[i];
      const twP = Math.ceil(t.w / 64) * 64;
      const thP = Math.ceil(t.h / 64) * 64;
      let p = sharp(src, { failOn: 'none' }).removeAlpha().extract({ left: t.x, top: t.y, width: t.w, height: t.h });
      if (twP > t.w || thP > t.h) {
        p = p.extend({ right: twP - t.w, bottom: thP - t.h, extendWith: 'copy' });
      }
      const buf = await p.png().toBuffer();
      throwIfAborted(signal);
      const res = await raceAbort(pipe(new Blob([buf])), signal);
      throwIfAborted(signal);
      const ch = res.channels || 3;
      const data = res.data;
      const tw = Math.min(t.w * scale, res.width);
      const th = Math.min(t.h * scale, res.height);

      // 写到输出缓冲；边缘块超出画布的部分裁掉
      for (let y = 0; y < th; y++) {
        const gy = t.y * scale + y;
        if (gy >= plan.outH) break;
        const wy =
          t.y === 0 || t.y + t.h >= H
            ? 1
            : Math.min(1, Math.min(y, th - 1 - y) / ov);
        for (let x = 0; x < tw; x++) {
          const gx = t.x * scale + x;
          if (gx >= plan.outW) break;
          const wx = t.x === 0 || t.x + t.w >= W ? 1 : Math.min(1, Math.min(x, tw - 1 - x) / ov);
          const wNew = Math.max(1, Math.round(wx * wy * 255));
          const oi = gy * plan.outW + gx;
          const si = (y * res.width + x) * ch;
          const di = oi * 3;
          const wOld = weights[oi];
          if (!wOld) {
            out[di] = data[si];
            out[di + 1] = data[si + 1];
            out[di + 2] = data[si + 2];
            weights[oi] = wNew;
          } else {
            const sum = wOld + wNew;
            out[di] = (out[di] * wOld + data[si] * wNew) / sum;
            out[di + 1] = (out[di + 1] * wOld + data[si + 1] * wNew) / sum;
            out[di + 2] = (out[di + 2] * wOld + data[si + 2] * wNew) / sum;
            weights[oi] = Math.min(255, sum);
          }
        }
      }
      onProgress?.((i + 1) / plan.tiles.length, {
        phase: 'inference',
        tile: i + 1,
        tiles: plan.tiles.length,
        indeterminate: false,
      });
    }
    onProgress?.(0.99, { phase: 'encode' });
    throwIfAborted(signal);
    await sharp(out, { raw: { width: plan.outW, height: plan.outH, channels: 3 } })
      .png()
      .toFile(outputPath);
    throwIfAborted(signal);
    onProgress?.(1);
    return { width: plan.outW, height: plan.outH, tiles: plan.tiles.length };
  } finally {
    if (tmpDown) await fs.promises.rm(tmpDown, { force: true }).catch(() => {});
  }
}
