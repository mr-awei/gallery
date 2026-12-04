// @ts-check
/**
 * SigLIP 零样本打分（本地打标用）。
 *
 * 为什么换掉「CLIP 余弦 + 手调阈值」：CLIP 的图文相似度是**成对**训练的余弦，
 * 不同短语之间的绝对值不可比，只能靠 softmax 温度硬凑；SigLIP 用的是 sigmoid 损失，
 * 模型直接输出「这张图与这句话匹配的概率」，每个标签互相独立 —— 这正是多标签打标
 * （一张图可以同时是「人像 + 户外 + 婚礼」）需要的性质。
 * 同等规模下 SigLIP 的零样本精度也稳定高于 CLIP ViT-B/32，是当前本地打标的公认基线
 * （Google SigLIP 论文 + transformers.js 的 zero-shot-image-classification 配方）。
 *
 * 工程约束与 CLIP / DINOv2 保持一致：
 * - 权重不随安装包分发，首次在下载中心点击时下载（int8，约 200MB），之后离线可用；
 * - 惰性加载，不用打标就不加载 onnxruntime；
 * - 模型不可用时调用方自动退回 CLIP，绝不因为缺模型让打标功能消失。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { MODEL_CACHE_DIR } from '../config.js';
import { withDevicePreference } from './onnx-device.js';
import { decodableImageInput } from './decodable-image.js';

export const SIGLIP_MODEL_ID = 'Xenova/siglip-base-patch16-224';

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

export const downloadState = { downloading: false, progress: 0, message: '', error: '' };

export function siglipCacheDir() {
  return path.join(MODEL_CACHE_DIR, SIGLIP_MODEL_ID);
}

/** 权重是否已落地（onnx > 1MB 才算完整） */
export function siglipDownloaded() {
  const dir = siglipCacheDir();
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

export function siglipReady() {
  return pipeReady;
}

export function siglipError() {
  return loadError;
}

function onProgress(p) {
  if (p?.status === 'progress' && p.total) {
    downloadState.progress = Math.round((p.loaded / p.total) * 100);
    downloadState.message = `SigLIP ${p.file || ''} ${downloadState.progress}%`.trim();
  } else if (p?.status === 'done' && p.file) {
    downloadState.message = `SigLIP ${p.file} 完成`;
  }
}

async function getPipe() {
  if (!pipePromise) {
    pipeReady = false;
    const { pipeline: tfPipeline } = await getTransformers();
    pipePromise = withDevicePreference(
      (device) =>
        tfPipeline('zero-shot-image-classification', SIGLIP_MODEL_ID, {
          dtype: 'q8',
          device,
          progress_callback: onProgress,
        }),
      'SigLIP'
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
export async function startSiglipInstall() {
  if (downloadState.downloading) return { ok: true, started: false };
  downloadState.downloading = true;
  downloadState.progress = 0;
  downloadState.error = '';
  downloadState.message = '准备下载 SigLIP…';
  (async () => {
    try {
      await getPipe();
      downloadState.progress = 100;
      downloadState.message = 'SigLIP 已就绪';
    } catch (err) {
      downloadState.error = String(err?.message || err).slice(0, 200);
      downloadState.message = '下载失败';
    } finally {
      downloadState.downloading = false;
    }
  })();
  return { ok: true, started: true };
}

export async function removeSiglipModel() {
  if (downloadState.downloading) throw new Error('正在下载，请稍后再试');
  const p = pipePromise ? await pipePromise.catch(() => null) : null;
  pipePromise = null;
  pipeReady = false;
  try {
    await p?.dispose?.();
  } catch {
    /* 句柄未释放时下面的 rm 会如实报错 */
  }
  await fsp.rm(siglipCacheDir(), { recursive: true, force: true });
  return { ok: true };
}

export async function siglipLoad() {
  try {
    await getPipe();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: loadError || err?.message || String(err) };
  }
}

/**
 * 一张图对一组文本短语的匹配概率。
 *
 * 短语要写成完整句子（"a portrait photo of a person"），不要只写「人像」：
 * SigLIP 的文本塔训练语料是自然句，单词标签的分布会明显更平。
 * hypothesis_template 传 '{}'，因为短语本身已经是完整句子，不能再套一层模板。
 *
 * @param {string|Buffer} input 图片路径或已解码的 Buffer
 * @param {string[]} labels
 * @returns {Promise<Map<string, number>>} label → 0..1
 */
export async function scoreLabels(input, labels = []) {
  const list = (labels || []).map((s) => String(s || '').trim()).filter(Boolean);
  if (!list.length) return new Map();
  const pipe = await getPipe();
  const src = typeof input === 'string' ? await decodableImageInput(input, { width: 512 }) : input;
  const blob = Buffer.isBuffer(src) ? new Blob([/** @type {any} */ (src)]) : src;
  const out = await pipe(blob, list, { hypothesis_template: '{}' });
  const map = new Map();
  for (const item of Array.isArray(out) ? out : []) {
    if (item && typeof item.label === 'string') map.set(item.label, Number(item.score) || 0);
  }
  return map;
}
