// @ts-check
import { getLibraryGeneration } from '../db.js';
import * as lib from '../library.js';
import { tunedConcurrency } from './perf.js';

/**
 * 缩略图后台补全队列。
 *
 * 为什么需要：库里常有「已登记但没生成缩略图」的图（上次导入被切库/关软件打断，
 * 大库能有上万张）。以前每条 /api/images/:id/thumb 请求都在请求里现场 sharp 解码，
 * 首屏几十张并发直接把 CPU 和 libvips 线程池打满 —— 表现就是切库后三四十秒才出图，
 * 期间点开大图也跟着卡。
 *
 * 现在：请求只查磁盘缓存，缺图立刻 404 交给前端占位，生成丢进这里限速跑。
 * 限并发 2 是刻意的：后台补图是「以后会更好」的工作，不该跟用户正在看的东西抢 CPU。
 */

const MAX_CONCURRENT = 2;
/** 用户正在看的卡片可以插队同步生成，但也要有上限，否则一次一屏又能打满 */
const MAX_SYNC = 3;

const queue = []; // 待生成的 id（FIFO）
const queued = new Set(); // 去重：同一张图只排一次
let running = 0;
let syncRunning = 0;
/** 失败计数与最后一条错误：以前 `.catch(() => '')` 把失败吞成空串，占位图永远不消失也无从排查 */
let failed = 0;
let lastError = '';
/**
 * 失败明细（桌面端要能看见「哪些图失败了、为什么」，而不是只有一个总数）。
 * 上限 200 条：失败的往往集中在同一批坏文件，留太多只会撑内存。
 * @type {Map<number, { id: number, reason: string, at: string }>}
 */
const failures = new Map();

/**
 * 坏图退避：id → 冷却结束时间。
 * 以前每次 /api/images/:id/thumb 404 都会 queueThumb 一次，坏文件变成「请求 → 失败 →
 * 再请求」的死循环（日志每 50 条刷一次，CPU 也一直浪费）。失败后进 10 分钟冷却，
 * 用户手动点重试会立即清掉冷却。
 */
const cooldowns = new Map();
const FAIL_COOLDOWN_MS = 10 * 60_000;

function noteFailure(id, err) {
  failed += 1;
  lastError = `#${id} ${err?.message || err}`;
  if (Number.isFinite(Number(id)) && failures.size < 200) {
    failures.set(Number(id), {
      id: Number(id),
      reason: String(err?.message || err || '未知错误').slice(0, 160),
      at: new Date().toISOString(),
    });
    cooldowns.set(Number(id), Date.now() + FAIL_COOLDOWN_MS);
  }
  // 只在前几次与每 50 次打一条：一次坏库可能是所有图都失败，逐条打会把日志刷爆
  if (failed <= 3 || failed % 50 === 0) {
    console.warn(`[thumb] 生成失败（累计 ${failed} 次）：${lastError}`);
  }
}

/** 正在补图的队列长度（诊断用） */
export function thumbQueueStats() {
  return {
    pending: queue.length,
    running,
    syncRunning,
    failed,
    lastError,
    failures: [...failures.values()].sort((a, b) => (a.at < b.at ? 1 : -1)),
  };
}

/** 把失败过的图重新排队（清空明细，便于观察这一轮的结果） */
export function retryFailedThumbs() {
  const ids = [...failures.keys()];
  failures.clear();
  for (const id of ids) cooldowns.delete(Number(id));
  let queuedCount = 0;
  for (const id of ids) if (queueThumb(id)) queuedCount++;
  return { requested: ids.length, queued: queuedCount };
}

/**
 * 只重试指定的一张。
 * 批量重试会把整张清单清空，遇到「200 条里只有一条是临时占用」时，
 * 用户要么全重跑一遍，要么只能干看着 —— 面板上逐条的重试按钮走这里。
 */
export function retryFailedThumb(id) {
  const n = Number(id);
  if (!Number.isFinite(n) || n <= 0) return { requested: 0, queued: 0 };
  const known = failures.delete(n);
  cooldowns.delete(n);
  return { requested: known ? 1 : 0, queued: queueThumb(n) ? 1 : 0 };
}

/** 清空失败明细（不重试，只让面板恢复干净） */
export function clearThumbFailures() {
  failures.clear();
  failed = 0;
  lastError = '';
}

/** 切库时清空：队列里的 id 属于旧库，继续跑会拿旧 id 去新库的 thumbs 目录里生成 */
export function clearThumbQueue() {
  queue.length = 0;
  queued.clear();
  // 冷却表按 id 记：切库后同一 id 已经是另一张图，沿用旧冷却会误伤
  cooldowns.clear();
}

async function generate(id) {
  // 生成期间可能切了库：id 与 thumbs 目录都会对不上，直接放弃
  const gen = getLibraryGeneration();
  const row = lib.getImage(id);
  // 行不存在 / 没有原图路径：这张图已经不在库里了，属于「无事可做」，不是失败
  if (!row || !row.abs_path) return '';
  if (getLibraryGeneration() !== gen) return '';
  const out = await lib.ensureThumb(id, row.abs_path);
  // ensureThumb 内部把异常吞成 null 再正常 resolve，队列的 .catch 永远不触发：
  // 结果是 failed/failures 恒为 0、「重试失败项」永远显示无可重试，坏图还会被每次
  // 404 重新排队（无上限）。这里显式抛出，让失败真的被记账。
  if (!out) throw new Error('缩略图生成失败（文件损坏或解码不了）');
  cooldowns.delete(Number(id));
  return out;
}

function pump() {
  // 同 preview-queue：并发按整机负载浮动，机器闲时多开一路、忙时收回来
  const limit = tunedConcurrency(MAX_CONCURRENT, { min: 1, max: 4 });
  while (running < limit && queue.length) {
    const id = queue.shift();
    queued.delete(id);
    running++;
    void generate(id)
      .catch((err) => noteFailure(id, err))
      .finally(() => {
        running--;
        pump();
      });
  }
}

/** 排进后台队列（幂等：已在队列里的不重复排） */
export function queueThumb(id) {
  const n = Number(id);
  if (!Number.isFinite(n) || n <= 0 || queued.has(n)) return false;
  // 失败退避期内不再排队：否则每次 404 都重排一次，坏图会把队列刷成死循环
  const until = cooldowns.get(n);
  if (until && Date.now() < until) return false;
  queued.add(n);
  queue.push(n);
  pump();
  return true;
}

/**
 * 用户正盯着这张图（卡片可见 / 刚滚动到）：给它一次优先机会。
 * 但同样受并发上限约束 —— 满了就返回 null，让调用方照常 404 + 走后台队列。
 */
export async function trySyncThumb(id) {
  if (syncRunning >= MAX_SYNC) return null;
  syncRunning++;
  try {
    return await generate(id);
  } catch (err) {
    noteFailure(id, err);
    return null;
  } finally {
    syncRunning--;
    pump();
  }
}
