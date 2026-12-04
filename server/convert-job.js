// @ts-check
// 格式转换后台任务：批量逐张转换，进度/取消/切库中止与画质增强保持一致。
// 批量转换必须串行：每张图一个 ImageMagick 进程，几十个并发会把内存吃满。
import { convertImage } from './lib/convert.js';
import { getImage } from './library.js';
import { getLibraryGeneration } from './db.js';
import { createJob, finishJob, jobProgress } from './jobs.js';

const state = {
  running: false,
  cancelled: false,
  total: 0,
  done: 0,
  skipped: 0,
  failed: 0,
  to: '',
  mode: 'copy',
  currentId: null,
  currentTitle: '',
  startedAt: null,
  finishedAt: null,
  lastError: '',
  noCompression: false,
  background: '',
  /** 副本保存位置（用户自选；空 = 原图同目录）。重试失败项时沿用同一个位置 */
  outDir: '',
  /** 失败项 id：done 面板可以「只重试失败项」，不用重跑整批 */
  /** @type {number[]} */
  failedIds: [],
  /** @type {AbortController|null} */
  abort: null,
  /** @type {any[]} */
  results: [],
};

export function jobStatus() {
  return {
    running: state.running,
    cancelled: state.cancelled,
    total: state.total,
    done: state.done,
    skipped: state.skipped,
    failed: state.failed,
    to: state.to,
    mode: state.mode,
    outDir: state.outDir,
    currentId: state.currentId,
    currentTitle: state.currentTitle,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    lastError: state.lastError,
    // 只回最近 20 条：1000 张的批量每 600ms 轮询一次，回全量会把状态接口变成流量黑洞
    results: state.results.slice(-20),
    failures: state.results.filter((r) => !r.ok && !r.skipped).slice(0, 50),
    failedIds: state.failedIds.slice(0, 2000),
  };
}

/**
 * @param {number[]} ids
 * @param {{to:string, mode?:'copy'|'overwrite', outDir?:string, noCompression?:boolean, background?:string}} opts
 */
export function startJob(ids, opts) {
  if (state.running) throw new Error('已有格式转换任务正在进行');
  if (!ids.length) throw new Error('没有需要转换的图片');
  Object.assign(state, {
    running: true,
    cancelled: false,
    total: ids.length,
    done: 0,
    skipped: 0,
    failed: 0,
    to: opts.to,
    mode: opts.mode === 'overwrite' ? 'overwrite' : 'copy',
    outDir: opts.mode === 'overwrite' ? '' : opts.outDir || '',
    noCompression: !!opts.noCompression,
    background: opts.background || '',
    currentId: null,
    currentTitle: '',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    lastError: '',
    failedIds: [],
    abort: new AbortController(),
    results: [],
  });
  run(ids, opts);
  return jobStatus();
}

/** 只重试上一轮失败的那些图（参数不变） */
export function retryFailed() {
  if (state.running) throw new Error('已有格式转换任务正在进行');
  const ids = state.failedIds.slice();
  if (!ids.length) throw new Error('没有需要重试的失败项');
  return startJob(ids, {
    to: state.to,
    mode: state.mode === 'overwrite' ? 'overwrite' : 'copy',
    outDir: state.outDir,
    noCompression: state.noCompression,
    background: state.background,
  });
}

async function run(ids, opts) {
  const generation = getLibraryGeneration();
  const jobId = createJob({
    kind: 'convert',
    title: `格式转换 ${ids.length} 张（→ ${String(opts.to).toUpperCase()}）`,
    payload: { ids, ...opts },
    total: ids.length,
  });
  let interrupted = false;
  for (const id of ids) {
    if (state.cancelled) break;
    // 切库后这批 id 在新库里指向别的图，继续写就是改错素材
    if (generation !== getLibraryGeneration()) {
      state.lastError = '已切换资源库，格式转换任务已中止';
      interrupted = true;
      break;
    }
    state.currentId = id;
    try {
      const row = getImage(id);
      state.currentTitle = row?.title || `图片 ${id}`;
    } catch {
      state.currentTitle = `图片 ${id}`;
    }
    try {
      const r = await convertImage(id, {
        to: opts.to,
        mode: opts.mode,
        outDir: opts.mode === 'overwrite' ? '' : opts.outDir || '',
        noCompression: !!opts.noCompression,
        background: opts.background,
        // 取消时真正杀掉 ImageMagick 进程，而不是等这张大图跑完
        signal: state.abort?.signal,
      });
      if (r.skipped) {
        state.skipped++;
        state.results.push({ id, ok: true, skipped: true, reason: r.reason || '' });
      } else {
        state.done++;
        state.results.push({
          id,
          ok: true,
          to: r.to,
          mode: r.mode,
          reused: !!r.reused,
          path: r.path,
          backup: r.backup || '',
          newId: r.newId || null,
          bytesBefore: r.bytesBefore,
          bytesAfter: r.bytesAfter,
        });
      }
    } catch (err) {
      const msg = String(/** @type {Error} */ (err)?.message || err);
      // 用户点了取消：当前这张被 kill 掉，不算失败，也不再往下跑
      if (state.cancelled || /** @type {any} */ (err)?.name === 'AbortError' || /abort|terminated/i.test(msg)) break;
      state.failed++;
      state.failedIds.push(id);
      state.lastError = msg;
      state.results.push({ id, ok: false, error: state.lastError });
    }
    state.currentId = null;
    jobProgress(jobId, {
      done: state.done,
      total: state.total,
      failed: state.failed,
      progress: Math.round(((state.done + state.skipped + state.failed) / Math.max(1, ids.length)) * 100),
      message: state.currentTitle ? `转换中：${state.currentTitle}` : '',
    });
  }
  state.running = false;
  state.currentId = null;
  state.currentTitle = '';
  state.abort = null;
  state.finishedAt = new Date().toISOString();
  finishJob(jobId, {
    status: state.cancelled ? 'canceled' : interrupted ? 'interrupted' : state.failed > 0 && state.done === 0 ? 'failed' : 'done',
    error: state.lastError,
    result: { done: state.done, skipped: state.skipped, failed: state.failed, to: state.to },
  });
}

export function cancelJob() {
  if (state.running) {
    state.cancelled = true;
    try {
      state.abort?.abort();
    } catch {
      /* 已经结束的 controller 再 abort 不报错，这里只是兜底 */
    }
  }
  return jobStatus();
}
