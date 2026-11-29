// @ts-check
/**
 * 实例级特征（DINOv2-small）：以图搜图「是不是同一个东西」的通道。
 *
 * 为什么 CLIP 不够：CLIP 是对齐图文训练的，擅长「这是一类什么东西」（类别层面），
 * 但对「同一只猫的两张照片」和「两只不同的猫」区分度有限 —— 检索时经常把同类异株
 * 排在最前面。DINOv2 是自监督视觉特征，实例区分（instance retrieval）显著更强，
 * 目前是本地以图搜图的公认基线（同类做法见 Meta 的 FAISS / DINOv2 retrieval 配方）。
 *
 * 工程约束与 CLIP 通道保持一致：
 * - 模型不随安装包分发，首次使用时下载（int8 量化，约 23MB），之后离线可用；
 * - 向量存 instance_vec 表（权威）+ 库目录下的 int16 磁盘索引（查询用）；
 * - 惰性加载：不用以图搜图就不会加载 onnxruntime；
 * - 模型不可用时全部 API 返回「未就绪」，上层自动退回 CLIP / pHash 方案。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { db, getLibraryGeneration, getActiveLibrary } from '../db.js';
import { MODEL_CACHE_DIR, DATA_DIR } from '../config.js';
import { withDevicePreference } from './onnx-device.js';
import { openIndex } from './clip-index.js';
import { scanBuckets } from './clip-scan.js';
import { decodableImageInput } from './decodable-image.js';

export const INSTANCE_MODEL_ID = 'onnx-community/dinov2-small';
export const INSTANCE_DIM = 384;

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

let extractorPromise = null;
let extractorReady = false;
let loadError = '';

export const downloadState = { downloading: false, progress: 0, message: '', error: '' };

export function instanceCacheDir() {
  return path.join(MODEL_CACHE_DIR, INSTANCE_MODEL_ID);
}

/** 权重是否已落地（onnx 大于 1MB 才算完整，半截文件不算） */
export function instanceDownloaded() {
  const dir = instanceCacheDir();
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

export function instanceReady() {
  return extractorReady;
}

export function instanceError() {
  return loadError;
}

function onProgress(p) {
  if (p?.status === 'progress' && p.total) {
    downloadState.progress = Math.round((p.loaded / p.total) * 100);
    downloadState.message = `DINOv2 ${p.file || ''} ${downloadState.progress}%`.trim();
  } else if (p?.status === 'done' && p.file) {
    downloadState.message = `DINOv2 ${p.file} 完成`;
  }
}

async function getExtractor() {
  if (!extractorPromise) {
    extractorReady = false;
    const { pipeline: tfPipeline } = await getTransformers();
    extractorPromise = withDevicePreference(
      (device) =>
        tfPipeline('image-feature-extraction', INSTANCE_MODEL_ID, {
          dtype: 'q8',
          device,
          progress_callback: onProgress,
        }),
      'DINOv2 图像塔'
    )
      .then((p) => {
        extractorReady = true;
        return p;
      })
      .catch((err) => {
        loadError = err?.message || String(err);
        extractorReady = false;
        extractorPromise = null;
        throw err;
      });
  }
  return extractorPromise;
}

/** 下载中心：主动加载（首次即触发下载） */
export async function startInstanceInstall() {
  if (downloadState.downloading) return { ok: true, started: false };
  downloadState.downloading = true;
  downloadState.progress = 0;
  downloadState.error = '';
  downloadState.message = '准备下载 DINOv2…';
  (async () => {
    try {
      await getExtractor();
      downloadState.progress = 100;
      downloadState.message = 'DINOv2 已就绪';
      // 装完就补建索引：用户装这个模型就是为了用以图搜图，
      // 不主动建索引的话第一次搜索会「什么都没搜到」，看起来像坏了
      setTimeout(() => {
        startBackfill().catch(() => {});
      }, 3000);
    } catch (err) {
      downloadState.error = String(err?.message || err).slice(0, 200);
      downloadState.message = '下载失败';
    } finally {
      downloadState.downloading = false;
    }
  })();
  return { ok: true, started: true };
}

export async function removeInstanceModel() {
  if (downloadState.downloading) throw new Error('正在下载，请稍后再试');
  const p = extractorPromise ? await extractorPromise.catch(() => null) : null;
  extractorPromise = null;
  extractorReady = false;
  try {
    await p?.dispose?.();
  } catch {
    /* 删除失败由下面的 rm 如实反馈 */
  }
  await fsp.rm(instanceCacheDir(), { recursive: true, force: true });
  return { ok: true };
}

export async function instanceLoad() {
  try {
    await getExtractor();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: loadError || err?.message || String(err) };
  }
}

function normalizeInPlace(v) {
  let norm = 0;
  for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

/** 路径 / Buffer → 384 维归一化特征（RAW/PSD 走内嵌预览，与 CLIP 同一策略） */
export async function embedImage(input) {
  const extractor = await getExtractor();
  const src = typeof input === 'string' ? await decodableImageInput(input, { width: 512 }) : input;
  const blob = Buffer.isBuffer(src) ? new Blob([/** @type {any} */ (src)]) : src;
  // 不依赖 pipeline 的 pooling 选项：实测这个 DINOv2 ONNX 会直接返回
  // [1, tokens, 384] 的完整 token 矩阵（98688 个数），传了 pooling 也不生效。
  // 因此自己取 CLS token（第 0 个）再归一化 —— 与 DINOv2 官方检索做法一致。
  const out = await extractor(blob);
  const data = out.data instanceof Float32Array ? out.data : new Float32Array(out.data);
  const dims = Array.isArray(out.dims) ? out.dims : [1, data.length];
  let vec;
  if (dims.length === 3) {
    const d = dims[2];
    vec = new Float32Array(d);
    for (let i = 0; i < d; i++) vec[i] = data[i];
  } else {
    vec = Float32Array.from(data);
  }
  if (vec.length !== INSTANCE_DIM) {
    throw new Error(`DINOv2 输出维度异常：期望 ${INSTANCE_DIM}，实际 ${vec.length}`);
  }
  return normalizeInPlace(vec);
}

/* ------------------------------ 存储与索引 ------------------------------ */

const indexes = new Map();

function indexDir(dim) {
  const root = getActiveLibrary()?.path || DATA_DIR;
  return path.join(root, 'instance-index', `d${dim}`);
}

function indexFor(dim) {
  let index = indexes.get(dim);
  if (!index) {
    index = openIndex(indexDir(dim), dim, {
      count: () => Number(db.prepare('SELECT COUNT(*) AS c FROM instance_vec WHERE dim = ?').get(dim)?.c || 0),
      iterate: function* () {
        const stmt = db.prepare('SELECT image_id, dim, vec FROM instance_vec WHERE dim = ?');
        const rows = typeof stmt.iterate === 'function' ? stmt.iterate(dim) : stmt.all(dim);
        for (const r of rows) {
          yield { id: r.image_id, vec: new Float32Array(r.vec.buffer, r.vec.byteOffset, dim) };
        }
      },
    });
    indexes.set(dim, index);
  }
  return index;
}

/** 索引不可用时的主线程兜底（仍按游标逐行，不物化整表） */
function scanFromDb(q, dim, { k, minCos, excludeId }) {
  const hits = [];
  const stmt = db.prepare('SELECT image_id, vec FROM instance_vec WHERE dim = ?');
  const rows = typeof stmt.iterate === 'function' ? stmt.iterate(dim) : stmt.all(dim);
  for (const r of rows) {
    if (r.image_id === excludeId) continue;
    const v = new Float32Array(r.vec.buffer, r.vec.byteOffset, dim);
    let dot = 0;
    let nb = 0;
    for (let j = 0; j < dim; j++) {
      dot += q[j] * v[j];
      nb += v[j] * v[j];
    }
    const cos = dot / Math.sqrt(nb || 1);
    if (cos >= minCos) hits.push({ id: r.image_id, cos });
  }
  hits.sort((a, b) => b.cos - a.cos);
  return hits.slice(0, k);
}

function exactCosine(q, ids, dim) {
  if (!ids.length) return new Map();
  const out = new Map();
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    const rows = db
      .prepare(`SELECT image_id, vec FROM instance_vec WHERE dim = ? AND image_id IN (${part.map(() => '?').join(',')})`)
      .all(dim, ...part);
    for (const r of rows) {
      const v = new Float32Array(r.vec.buffer, r.vec.byteOffset, dim);
      let s = 0;
      for (let j = 0; j < dim; j++) s += q[j] * v[j];
      out.set(r.image_id, s / (Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1));
    }
  }
  return out;
}

function keepLive(hits) {
  if (!hits.length) return hits;
  const ids = hits.map((h) => h.id);
  const live = new Set(
    db
      .prepare(`SELECT id FROM images WHERE id IN (${ids.map(() => '?').join(',')})`)
      .all(...ids)
      .map((r) => r.id)
  );
  return hits.filter((h) => live.has(h.id));
}

export function embeddingCount() {
  return Number(db.prepare('SELECT COUNT(*) AS c FROM instance_vec').get()?.c || 0);
}

export function saveEmbedding(imageId, vec) {
  db.prepare(
    'INSERT INTO instance_vec(image_id, dim, vec, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(image_id) DO UPDATE SET dim = excluded.dim, vec = excluded.vec'
  ).run(imageId, vec.length, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength), new Date().toISOString());
  try {
    indexFor(vec.length).upsert(imageId, vec);
  } catch (err) {
    console.warn('[instance] 向量索引写入失败，将在下次查询时重建：', err?.message || err);
    indexes.get(vec.length)?.invalidate();
  }
}

export function deleteEmbedding(imageId) {
  db.prepare('DELETE FROM instance_vec WHERE image_id = ?').run(imageId);
  for (const index of indexes.values()) {
    try {
      index.remove(imageId);
    } catch {
      index.invalidate();
    }
  }
}

export function getEmbedding(imageId) {
  const row = db.prepare('SELECT dim, vec FROM instance_vec WHERE image_id = ?').get(imageId);
  if (!row) return null;
  return normalizeInPlace(new Float32Array(row.vec.buffer, row.vec.byteOffset, row.dim));
}

/** 重建特征（图片被覆盖后调用）；未就绪时静默跳过，补算任务会兜底 */
export async function reembed(imageId, input) {
  if (!extractorReady) return;
  try {
    saveEmbedding(imageId, await embedImage(input));
  } catch (err) {
    console.error('[instance] 建模失败', imageId, err?.message || err);
  }
}

export function forget(imageId) {
  try {
    deleteEmbedding(imageId);
  } catch {
    /* 表可能还不存在（老库尚未迁移）：忽略 */
  }
}

export function resetInstanceCache() {
  for (const index of indexes.values()) index.close();
  indexes.clear();
  if (worker) {
    worker.terminate().catch(() => {});
    worker = null;
  }
  pending.clear();
}

/* -------------------------------- 查询 -------------------------------- */

let worker = null;
let seq = 0;
const pending = new Map();

function getWorker() {
  if (worker) return worker;
  try {
    const w = new Worker(new URL('../clip-search-worker.js', import.meta.url));
    w.on('message', (msg) => {
      const p = pending.get(msg.seq);
      if (!p) return;
      pending.delete(msg.seq);
      if (msg.ok) p.resolve(msg.hits);
      else p.reject(new Error(msg.error || 'DINOv2 扫描 worker 执行失败'));
    });
    w.on('error', () => {
      for (const p of pending.values()) p.reject(new Error('DINOv2 扫描 worker 出错'));
      pending.clear();
      worker = null;
    });
    w.on('exit', () => {
      worker = null;
      for (const p of pending.values()) p.reject(new Error('DINOv2 扫描 worker 已退出'));
      pending.clear();
    });
    w.unref?.();
    worker = w;
  } catch {
    worker = null;
  }
  return worker;
}

/** 全库与 vec 余弦最高的前 k 个（排除自身） */
export async function topSimilar(vec, { k = 24, minCos = 0.45, excludeId = 0 } = {}) {
  const dim = vec.length;
  const q = normalizeInPlace(Float32Array.from(vec));
  const index = indexFor(dim);
  let raw;
  try {
    const buckets = index.plan(q, minCos);
    if (!buckets.length) return [];
    const w = getWorker();
    if (w) {
      const mySeq = ++seq;
      raw = await new Promise((resolve, reject) => {
        pending.set(mySeq, { resolve, reject });
        const copy = Float32Array.from(q);
        try {
          w.postMessage({ seq: mySeq, payload: { dim, buckets, query: copy.buffer, k: k * 2, minCos, excludeId } }, [
            copy.buffer,
          ]);
        } catch (err) {
          pending.delete(mySeq);
          reject(err);
        }
      });
    } else {
      raw = scanBuckets({ dim, buckets, query: q, k: k * 2, minCos, excludeId });
    }
  } catch (err) {
    console.warn('[instance] 磁盘索引扫描失败，回退 DB 逐行比对：', err?.message || err);
    return keepLive(scanFromDb(q, dim, { k, minCos, excludeId }));
  }
  if (!raw.length) return [];
  const exact = exactCosine(q, raw.map((h) => h.id), dim);
  return keepLive(
    raw
      .map((h) => ({ id: h.id, cos: exact.get(h.id) ?? h.cos }))
      .sort((a, b) => b.cos - a.cos)
      .slice(0, k)
  );
}

/* ------------------------------- 全库补算 ------------------------------- */

const backfillState = { running: false, done: 0, total: 0, error: '', cancelled: false };

export function backfillStatus() {
  return {
    running: backfillState.running,
    done: backfillState.done,
    total: backfillState.total,
    error: backfillState.error,
    cancelled: backfillState.cancelled,
    indexed: embeddingCount(),
    model: INSTANCE_MODEL_ID,
    ready: extractorReady,
    loadError,
  };
}

export function cancelBackfill() {
  if (!backfillState.running) return false;
  backfillState.cancelled = true;
  return true;
}

/** 为所有缺失实例特征的图片补算（后台跑） */
export async function startBackfill() {
  if (backfillState.running) return { ok: false, message: '补算正在进行中' };
  const generation = getLibraryGeneration();
  const total = Number(
    db.prepare('SELECT COUNT(*) AS c FROM images WHERE id NOT IN (SELECT image_id FROM instance_vec)').get()?.c || 0
  );
  backfillState.running = true;
  backfillState.done = 0;
  backfillState.total = total;
  backfillState.error = '';
  backfillState.cancelled = false;
  (async () => {
    try {
      await getExtractor();
      const batch = db.prepare(
        'SELECT id, abs_path FROM images WHERE id < ? AND id NOT IN (SELECT image_id FROM instance_vec) ORDER BY id DESC LIMIT ?'
      );
      let cursor = Number.MAX_SAFE_INTEGER;
      for (;;) {
        const rows = batch.all(cursor, 200);
        if (!rows.length) break;
        cursor = rows[rows.length - 1].id;
        for (const { id, abs_path } of rows) {
          if (backfillState.cancelled) break;
          if (generation !== getLibraryGeneration()) {
            backfillState.error = '已切换资源库，补算中止';
            return;
          }
          try {
            if (fs.existsSync(abs_path)) saveEmbedding(id, await embedImage(abs_path));
          } catch (err) {
            console.error('[instance] 建模失败', id, err?.message || err);
          }
          backfillState.done++;
          await new Promise((r) => setImmediate(r));
        }
        if (backfillState.cancelled) break;
        if (generation !== getLibraryGeneration()) break;
      }
    } catch (err) {
      backfillState.error = err?.message || String(err);
    } finally {
      backfillState.running = false;
      backfillState.cancelled = false;
    }
  })();
  return { ok: true, total };
}
