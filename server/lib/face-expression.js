// @ts-check
/**
 * 离线表情识别（自然 / 好看程度）—— 默认 EmotiEffLib enet_b2_8，可选 POSTER-Var 增强。
 *
 * - 默认模型：EmotiEffLib enet_b2_8（AffectNet-8，EfficientNet-B2，约 30.8MB ONNX，260×260 RGB，
 *   ImageNet 均值方差归一化；输出 8 类 logits：Anger, Contempt, Disgust, Fear, Happiness, Neutral,
 *   Sadness, Surprise），原始权重来自 sb-ai-lab/EmotiEffLib（Apache-2.0）。
 * - 增强模型：POSTER-Var（AffectNet-8 64.27% / 7 类 67.91%）。作者官方权重只发在百度网盘，
 *   没有公开直链；下载中心里如实标注，检测到本地 ONNX 后可切换为增强（输入按单图 224×224 通用分类器适配，
 *   双输入/带关键点版本会明确报错而不是瞎跑）。默认永远优先 enet_b2_8。
 * - 打分不再只看单一 happy：交给 expression-rules.js 规则库（8 类先验、复合表情、置信度收缩、画质上下文）。
 * - 没有模型或没检测到人脸时返回 null（faces.expression 写 -1，界面显示「—」），不拿身份/清晰度冒充表情。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';
import { MODEL_CACHE_DIR } from '../config.js';
import { createOrtSession } from './onnx-device.js';
import { evaluateExpression, normalizeProbs, RULES_VERSION } from './expression-rules.js';

export const EXPRESSION_ROOT = path.join(MODEL_CACHE_DIR, 'face-expression');

export const EXPRESSION_MODELS = {
  emotieff: {
    key: 'emotieff',
    catalogId: 'face:expression-emotieff',
    label: 'EmotiEffLib enet_b2_8（默认）',
    file: 'enet_b2_8.onnx',
    dir: path.join(EXPRESSION_ROOT, 'emotieff'),
    size: 30_779_724,
    minSize: 30_000_000,
    sha256: '180a9d4845b59393de4511598a0d1d34b705034691ea32959ce5009db7cf52b7',
    inputSize: 260,
    classes: ['anger', 'contempt', 'disgust', 'fear', 'happiness', 'neutral', 'sadness', 'surprise'],
    urls: [
      'https://gh-proxy.com/https://raw.githubusercontent.com/sb-ai-lab/EmotiEffLib/main/models/affectnet_emotions/onnx/enet_b2_8.onnx',
      'https://raw.githubusercontent.com/sb-ai-lab/EmotiEffLib/main/models/affectnet_emotions/onnx/enet_b2_8.onnx',
      'https://cdn.jsdelivr.net/gh/sb-ai-lab/EmotiEffLib@main/models/affectnet_emotions/onnx/enet_b2_8.onnx',
    ],
  },
  'poster-var': {
    key: 'poster-var',
    catalogId: 'face:expression-poster-var',
    label: 'POSTER-Var（增强）',
    file: 'poster-var.onnx',
    dir: path.join(EXPRESSION_ROOT, 'poster-var'),
    size: 45_908_998,
    minSize: 45_000_000,
    sha256: 'a76443160272da0b3d51e8f817e3c0bfa49f6e944b383fd7b38803ae3c4e25f9',
    inputSize: 224,
    // AffectNet-8 官方顺序：neutral, happiness, surprise, sadness, anger, disgust, fear, contempt
    classes: ['neutral', 'happiness', 'surprise', 'sadness', 'anger', 'disgust', 'fear', 'contempt'],
    urls: [
      'https://gh-proxy.com/https://raw.githubusercontent.com/mr-awei/gallery/models/poster-var/poster-var.onnx',
      'https://raw.githubusercontent.com/mr-awei/gallery/models/poster-var/poster-var.onnx',
      'https://gitee.com/mr-awei/gallery/raw/models/poster-var/poster-var.onnx',
    ],
  },
};

export const EXPRESSION_MODEL_KEYS = Object.keys(EXPRESSION_MODELS);
export const DEFAULT_EXPRESSION_MODEL = 'emotieff';

const newState = () => ({ downloading: false, progress: 0, message: '', error: '', controller: /** @type {AbortController|null} */ (null) });
export const downloadStates = {
  emotieff: newState(),
  'poster-var': newState(),
};

let cacheDirOverride = '';

/** 供测试/单测覆盖缓存目录 */
export function setExpressionCacheDir(dir) {
  cacheDirOverride = dir || '';
  sessionPromises.clear();
}

export function expressionCacheDir(key = DEFAULT_EXPRESSION_MODEL) {
  const m = EXPRESSION_MODELS[key];
  if (!m) return EXPRESSION_ROOT;
  return cacheDirOverride ? path.join(cacheDirOverride, key) : m.dir;
}

export function expressionModelFile(key = DEFAULT_EXPRESSION_MODEL) {
  const m = EXPRESSION_MODELS[key];
  if (!m) return '';
  const dir = expressionCacheDir(key);
  if (key === 'poster-var') {
    // 增强模型由用户/脚本放入任意 *.onnx 文件；优先使用标准名
    try {
      const names = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.onnx'));
      const preferred = names.find((f) => f === 'poster-var.onnx') || names.find((f) => f.startsWith('poster-var')) || names[0];
      return preferred ? path.join(dir, preferred) : path.join(dir, 'poster-var.onnx');
    } catch {
      return path.join(dir, 'poster-var.onnx');
    }
  }
  return path.join(dir, m.file);
}

export function expressionDownloaded(key = DEFAULT_EXPRESSION_MODEL) {
  const m = EXPRESSION_MODELS[key];
  if (!m) return false;
  const file = expressionModelFile(key);
  try {
    const st = fs.statSync(file);
    return key === 'emotieff' ? st.size === m.size : st.size >= m.minSize;
  } catch {
    return false;
  }
}

/** 返回当前启用的表情模型 key；已装增强模型且用户选了才用增强，默认始终 enet_b2_8 */
export function getActiveExpressionModel() {
  const prefFile = path.join(expressionCacheDir('emotieff'), '..', 'active.json');
  let pref = '';
  try {
    pref = String(JSON.parse(fs.readFileSync(prefFile, 'utf8')).model || '');
  } catch {
    /* 没选过 */
  }
  if (pref === 'poster-var' && expressionDownloaded('poster-var')) return 'poster-var';
  if (expressionDownloaded('emotieff')) return 'emotieff';
  if (expressionDownloaded('poster-var')) return 'poster-var';
  return DEFAULT_EXPRESSION_MODEL;
}

/** 切换表情模型：只允许已安装的模型；默认永远是 emotieff */
export function setActiveExpressionModel(key) {
  if (!EXPRESSION_MODELS[key]) return { ok: false, error: '未知的表情模型' };
  if (!expressionDownloaded(key)) {
    return {
      ok: false,
      error:
        key === 'poster-var'
          ? 'POSTER-Var 增强模型尚未安装，请先到设置 → 下载中心下载（约 45.9MB）'
          : 'EmotiEffLib 默认模型尚未下载，请先点「下载」',
    };
  }
  const prefFile = path.join(expressionCacheDir('emotieff'), '..', 'active.json');
  try {
    fs.mkdirSync(path.dirname(prefFile), { recursive: true });
    fs.writeFileSync(prefFile, JSON.stringify({ model: key, updatedAt: new Date().toISOString() }, null, 2));
  } catch (err) {
    return { ok: false, error: `保存模型选择失败：${err?.message || err}` };
  }
  return { ok: true, model: key };
}

function onProgress(state, loaded, total, fileName = 'enet_b2_8.onnx') {
  const pct = total > 0 ? Math.round((loaded / total) * 100) : -1;
  state.progress = pct;
  state.message = `下载 ${fileName} ${pct >= 0 ? pct + '%' : ''}（${(loaded / 1048576).toFixed(1)}MB${total > 0 ? ' / ' + (total / 1048576).toFixed(1) + 'MB' : ''}）`;
}

async function downloadToFile(urls, destPart, expectedSize, state, signal, fileName) {
  let lastErr = null;
  for (const url of urls) {
    if (signal.aborted) throw new Error('已取消');
    try {
      state.message = `连接下载源…`;
      const res = await fetch(url, { signal, redirect: 'follow', headers: { 'User-Agent': 'TuKu/1.2' } });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const total = Number(res.headers.get('content-length')) || expectedSize;
      let loaded = 0;
      let lastTick = 0;
      const counter = new Transform({
        transform(chunk, _enc, cb) {
          loaded += chunk.length;
          if (Date.now() - lastTick > 250) {
            lastTick = Date.now();
            onProgress(state, loaded, total, fileName);
          }
          cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(/** @type {any} */ (res.body)), counter, fs.createWriteStream(destPart));
      if (expectedSize && loaded !== expectedSize) throw new Error(`文件大小不符（${loaded} / ${expectedSize}）`);
      return;
    } catch (err) {
      lastErr = err;
      try {
        if (fs.existsSync(destPart)) fs.unlinkSync(destPart);
      } catch {
        /* ignore */
      }
      if (signal.aborted) throw new Error('已取消', { cause: err });
      console.warn('[expression] 下载源失败，尝试下一个：', url, err?.message || err);
    }
  }
  throw lastErr || new Error('没有可用的下载源');
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (d) => hash.update(d));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 下载中心：开始下载 EmotiEffLib 默认模型或 POSTER-Var 增强模型 */
export async function startExpressionInstall(key = 'emotieff') {
  const m = EXPRESSION_MODELS[key];
  if (!m) return { ok: false, error: '未知的表情模型' };
  if (!m.urls?.length) return { ok: false, error: `${m.label} 暂无可用下载源` };
  const state = downloadStates[key];
  if (state.downloading) return { ok: true, started: false };
  if (expressionDownloaded(key)) return { ok: false, error: '已经安装' };
  state.downloading = true;
  state.progress = 0;
  state.error = '';
  state.message = `准备下载 ${m.label}…`;
  state.controller = new AbortController();
  const signal = state.controller.signal;
  (async () => {
    const dir = expressionCacheDir(key);
    const dest = path.join(dir, m.file);
    const part = dest + '.part';
    try {
      await fsp.mkdir(dir, { recursive: true });
      await downloadToFile(m.urls, part, m.size, state, signal, m.file);
      const hash = await sha256File(part);
      if (m.sha256 && hash.toLowerCase() !== m.sha256.toLowerCase()) {
        throw new Error(`SHA-256 校验失败（${hash.slice(0, 12)}…）`);
      }
      await fsp.rename(part, dest);
      state.progress = 100;
      state.message = `${m.label} 已就绪`;
    } catch (err) {
      try {
        if (fs.existsSync(part)) await fsp.unlink(part);
      } catch {
        /* ignore */
      }
      state.error = String(err?.message || err).slice(0, 240);
      state.message = state.error === '已取消' ? '已取消下载' : '下载失败';
    } finally {
      state.downloading = false;
      state.controller = null;
    }
  })();
  return { ok: true, started: true };
}

export function cancelExpressionInstall(key = 'emotieff') {
  const state = downloadStates[key];
  if (!state?.downloading) return false;
  try {
    state.controller?.abort();
  } catch {
    /* ignore */
  }
  return true;
}

/** 删除某个表情模型并清掉已加载会话 */
export async function removeExpressionModel(key = DEFAULT_EXPRESSION_MODEL) {
  const m = EXPRESSION_MODELS[key];
  if (!m) throw new Error('未知的表情模型');
  if (downloadStates[key]?.downloading) throw new Error('正在下载，请稍后再试');
  sessionPromises.delete(key);
  await fsp.rm(expressionCacheDir(key), { recursive: true, force: true });
  return { ok: true };
}

export function expressionModelReport(key = DEFAULT_EXPRESSION_MODEL) {
  const m = EXPRESSION_MODELS[key];
  if (!m) return null;
  const state = downloadStates[key];
  let size;
  try {
    const file = expressionModelFile(key);
    size = fs.statSync(file).size;
  } catch {
    size = 0;
  }
  return {
    key,
    catalogId: m.catalogId,
    label: m.label,
    installed: expressionDownloaded(key),
    manualOnly: !!m.manualOnly,
    size,
    path: expressionCacheDir(key),
    ...(state.downloading
      ? { state: 'downloading', progress: state.progress, message: state.message, error: state.error }
      : state.error
        ? { error: state.error, message: state.message }
        : {}),
  };
}

export function expressionStatus() {
  return {
    model: getActiveExpressionModel(),
    defaultModel: DEFAULT_EXPRESSION_MODEL,
    rulesVersion: RULES_VERSION,
    models: Object.fromEntries(EXPRESSION_MODEL_KEYS.map((k) => [k, expressionModelReport(k)])),
  };
}

/* ── 推理 ─────────────────────────────────────────────── */

/** @type {Map<string, Promise<any>>} */
const sessionPromises = new Map();

async function getSession(key) {
  if (!sessionPromises.has(key)) {
    const promise = (async () => {
      const file = expressionModelFile(key);
      if (!fs.existsSync(file)) throw new Error('表情模型文件不存在');
      const ort = await import('onnxruntime-node');
      return createOrtSession(ort, file, `表情模型 ${key}`);
    })();
    sessionPromises.set(key, promise);
    promise.catch(() => sessionPromises.delete(key));
  }
  return sessionPromises.get(key);
}

/** 给单测/监控：释放 session */
export async function disposeExpressionSessions() {
  for (const p of sessionPromises.values()) {
    try {
      const s = await p;
      await s?.release?.();
    } catch {
      /* ignore */
    }
  }
  sessionPromises.clear();
}

/** 裁剪正方形人脸 → size×size RGB → ImageNet 归一化 Float32 CHW Tensor */
export async function faceTensor(ort, work, box, size) {
  const W = work.width;
  const H = work.height;
  const [nx1, ny1, nx2, ny2] = box;
  const cx = ((nx1 + nx2) / 2) * W;
  const cy = ((ny1 + ny2) / 2) * H;
  const bw = (nx2 - nx1) * W;
  const bh = (ny2 - ny1) * H;
  const side = Math.max(8, Math.max(bw, bh) * 1.3);
  const left = Math.max(0, Math.round(cx - side / 2));
  const top = Math.max(0, Math.round(cy - side / 2));
  const right = Math.min(W, Math.round(cx + side / 2));
  const bottom = Math.min(H, Math.round(cy + side / 2));
  const cw = Math.max(8, right - left);
  const ch = Math.max(8, bottom - top);
  const { data } = await sharp(Buffer.from(work.data.buffer, work.data.byteOffset, work.data.byteLength), {
    raw: { width: W, height: H, channels: 4 },
  })
    .extract({ left, top, width: cw, height: ch })
    .removeAlpha()
    .resize(size, size, { fit: 'cover' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const mean = [0.485, 0.456, 0.406];
  const std = [0.229, 0.224, 0.225];
  const arr = new Float32Array(3 * size * size);
  for (let i = 0, p = 0, plane = 0; i < size * size; i++) {
    arr[plane + i] = (data[p++] / 255 - mean[0]) / std[0];
    arr[plane + i + size * size] = (data[p++] / 255 - mean[1]) / std[1];
    arr[plane + i + 2 * size * size] = (data[p++] / 255 - mean[2]) / std[2];
  }
  return new ort.Tensor('float32', arr, [1, 3, size, size]);
}

function softmax(logits) {
  let max = -Infinity;
  for (let i = 0; i < logits.length; i++) if (logits[i] > max) max = logits[i];
  const exps = Array.from(logits, (v) => Math.exp(v - max));
  const sum = exps.reduce((a, b) => a + b, 0) || 1;
  return exps.map((v) => v / sum);
}

function probsFromOutput(out, key) {
  const dims = Array.isArray(out?.dims) ? out.dims : [];
  const n = dims[dims.length - 1] || 0;
  const logits = Array.from(out?.data || [], Number);
  if (!logits.length) return null;
  const vec = n > 0 && logits.length % n === 0 ? logits.slice(logits.length - n) : logits;
  const sm = softmax(vec);
  const m = EXPRESSION_MODELS[key];
  if (sm.length === 8) {
    return Object.fromEntries(m.classes.map((c, i) => [c, sm[i]]));
  }
  if (sm.length === 7) {
    // POSTER-Var / POSTER++ 7 类顺序：Anger, Disgust, Fear, Happiness, Neutral, Sadness, Surprise
    const seven = ['anger', 'disgust', 'fear', 'happiness', 'neutral', 'sadness', 'surprise'];
    const probs = { contempt: 0 };
    seven.forEach((c, i) => (probs[c] = sm[i]));
    return probs;
  }
  return null;
}

/** 兼容旧测试/调用：纯概率 → 自然好看分 */
export function scorePleasantExpression(probs = {}) {
  const r = evaluateExpression(probs);
  return r ? r.score : -1;
}

/**
 * 对单张脸打分：自动使用当前启用模型（默认 EmotiEffLib），返回规则结果或 null。
 * @param {{data:Buffer|Uint8Array,width:number,height:number}} work
 * @param {number[]} box 归一化框 [x1,y1,x2,y2]
 * @param {{facePx?:number,lap?:number,frontal?:number,clipHi?:number}} [context]
 */
export async function scoreFaceExpression(work, box, context = {}) {
  const key = getActiveExpressionModel();
  if (!expressionDownloaded(key)) return null;
  try {
    const session = await getSession(key);
    if (!session?.inputNames?.length) return null;
    // 增强模型若是多输入（图片+关键点）架构，当前适配层不会瞎塞假关键点
    if (session.inputNames.length !== 1) {
      console.warn(`[expression] ${key} 是多输入模型（${session.inputNames.join(',')}），需要对应关键点流水线，暂按未就绪处理`);
      return null;
    }
    const ort = await import('onnxruntime-node');
    const m = EXPRESSION_MODELS[key];
    const input = await faceTensor(ort, work, box, m.inputSize);
    const feeds = { [session.inputNames[0]]: input };
    const out = await session.run(feeds);
    const raw = out[session.outputNames[0]];
    const probs = probsFromOutput(raw, key);
    if (!probs) return null;
    const normalized = normalizeProbs(probs);
    const result = evaluateExpression(normalized, { ...context, model: key });
    if (!result) return null;
    return { ...result, score: result.score, model: key, label: result.label };
  } catch (err) {
    console.warn('[expression] 表情推理失败：', err?.message || err);
    return null;
  }
}