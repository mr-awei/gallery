// @ts-check
/**
 * 离线表情识别（自然 / 好看程度）—— 只看表情，不看「是不是同一个人」。
 *
 * 模型：Xenova/facial_emotions_image_detection（ViT，7 类：sad/disgust/angry/neutral/fear/surprise/happy），
 * 原始权重 dima806/facial_emotions_image_detection；用项目已有的 @huggingface/transformers 跑量化 ONNX，
 * 首次在下载中心点击后落到模型缓存，之后断网可用。不用 ArcFace 身份特征判断表情。
 *
 * 打分：先把 7 类概率折算成「愉悦度」（happy 100 / neutral 78 / surprise 58 / sad 35 / fear 28 / angry 20 / disgust 15），
 * 再用置信度向中性 62 分收缩（模型犹豫时不乱给高分/低分），得到 0~100 的「表情自然好看分」。
 * 没有模型或没检测到人脸时写 -1（界面显示「—」，并提示运行人脸模型），不拿清晰度顶替表情分。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { MODEL_CACHE_DIR } from '../config.js';
import { withDevicePreference } from './onnx-device.js';

export const EXPRESSION_MODEL_ID = 'Xenova/facial_emotions_image_detection';

export const downloadState = { downloading: false, progress: 0, message: '', error: '' };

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

let pipePromise = null;
let pipeReady = false;
let loadError = '';

function onProgress(p) {
  if (p?.status === 'progress' && p.total) {
    downloadState.progress = Math.round((p.loaded / p.total) * 100);
    downloadState.message = `表情模型 ${p.file || ''} ${downloadState.progress}%`.trim();
  } else if (p?.status === 'done' && p.file) {
    downloadState.message = `表情模型 ${p.file} 完成`;
  }
}

export function expressionCacheDir() {
  return path.join(MODEL_CACHE_DIR, EXPRESSION_MODEL_ID);
}

/** 权重是否已落地（onnx > 1MB 才算完整，半截文件不算） */
export function expressionDownloaded() {
  const dir = expressionCacheDir();
  try {
    return fs.readdirSync(dir, { recursive: true }).some((f) => {
      const name = String(f);
      if (!name.endsWith('.onnx')) return false;
      try {
        return fs.statSync(path.join(dir, name)).size > 1024 * 1024;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

export const expressionReady = () => pipeReady;
export const expressionError = () => loadError;

async function getPipe() {
  if (!pipePromise) {
    pipeReady = false;
    const { pipeline: tfPipeline } = await getTransformers();
    pipePromise = withDevicePreference(
      (device) =>
        tfPipeline('image-classification', EXPRESSION_MODEL_ID, {
          dtype: 'q8',
          device,
          progress_callback: onProgress,
        }),
      '表情识别'
    )
      .then((p) => {
        pipeReady = true;
        return p;
      })
      .catch((err) => {
        loadError = err?.message || String(err);
        pipeReady = false;
        pipePromise = null;
        throw err;
      });
  }
  return pipePromise;
}

/** 下载中心：主动加载（首次即触发下载） */
export async function startExpressionInstall() {
  if (downloadState.downloading) return { ok: true, started: false };
  downloadState.downloading = true;
  downloadState.progress = 0;
  downloadState.error = '';
  downloadState.message = '准备下载表情模型…';
  (async () => {
    try {
      await getPipe();
      downloadState.progress = 100;
      downloadState.message = '表情模型已就绪';
    } catch (err) {
      downloadState.error = String(err?.message || err).slice(0, 200);
      downloadState.message = '下载失败';
    } finally {
      downloadState.downloading = false;
    }
  })();
  return { ok: true, started: true };
}

export async function removeExpressionModel() {
  if (downloadState.downloading) throw new Error('正在下载，请稍后再试');
  const p = pipePromise ? await pipePromise.catch(() => null) : null;
  pipePromise = null;
  pipeReady = false;
  loadError = '';
  try {
    await p?.dispose?.();
  } catch {
    /* 句柄未释放时下面的 rm 会如实报错 */
  }
  await fsp.rm(expressionCacheDir(), { recursive: true, force: true });
  return { ok: true };
}

/** 7 类表情概率 → 0~100「自然好看」分；纯函数，便于单测 */
export function scorePleasantExpression(probs = {}) {
  const G = { happy: 100, neutral: 78, surprise: 58, sad: 35, fear: 28, angry: 20, disgust: 15 };
  let total = 0;
  let weighted = 0;
  let top = 0;
  for (const [label, base] of Object.entries(G)) {
    const p = Math.max(0, Number(probs[label]) || 0);
    total += p;
    weighted += p * base;
    if (p > top) top = p;
  }
  if (!(total > 1e-6)) return -1;
  const raw = weighted / total;
  // 置信度越低头像越接近 62（中性略偏正）；高置信度完全采用表情倾向
  const conf = Math.max(0, Math.min(1, top / Math.max(0.2, total)));
  const score = 62 + (raw - 62) * (0.35 + 0.65 * conf);
  return Math.round(Math.max(0, Math.min(100, score)) * 10) / 10;
}

/**
 * 从工作图 RGBA 裁出人脸 → 224×224 JPEG → ViT 分类 → 0~100 表情分。
 * 没有安装表情模型时直接返回 -1，绝不触发隐式下载。
 * @param {{data:Buffer|Uint8Array,width:number,height:number}} work
 * @param {number[]} box 归一化框 [x1,y1,x2,y2]
 */
export async function scoreFaceExpression(work, box) {
  if (!expressionDownloaded()) return -1;
  try {
    const [nx1, ny1, nx2, ny2] = box;
    const pad = 0.12;
    const bw = (nx2 - nx1) * work.width;
    const bh = (ny2 - ny1) * work.height;
    const x1 = Math.max(0, Math.floor(nx1 * work.width - bw * pad));
    const y1 = Math.max(0, Math.floor(ny1 * work.height - bh * pad));
    const x2 = Math.min(work.width, Math.ceil(nx2 * work.width + bw * pad));
    const y2 = Math.min(work.height, Math.ceil(ny2 * work.height + bh * pad));
    const cw = Math.max(8, x2 - x1);
    const ch = Math.max(8, y2 - y1);
    const jpeg = await sharp(work.data, { raw: { width: work.width, height: work.height, channels: 4 } })
      .extract({ left: x1, top: y1, width: cw, height: ch })
      .removeAlpha()
      .resize(224, 224, { fit: 'cover' })
      .jpeg({ quality: 90 })
      .toBuffer();
    const pipe = await getPipe();
    // 与 siglip.js 同路：给 pipeline 传 Blob（transformers.js 在 Node 里直接支持），不依赖 data URL 解析
    const out = await pipe(new Blob([jpeg], { type: 'image/jpeg' }), { topk: 7 });
    const probs = {};
    for (const row of Array.isArray(out) ? out : []) {
      const label = String(row?.label || '').toLowerCase().trim();
      if (label) probs[label] = Number(row.score) || 0;
    }
    return scorePleasantExpression(probs);
  } catch (err) {
    loadError = err?.message || String(err);
    return -1;
  }
}