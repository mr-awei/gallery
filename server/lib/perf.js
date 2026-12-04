// @ts-check
/**
 * 运行时性能监测 + 动态并发调节。
 *
 * 背景：导入/采集/缩略图补全都是后台批量活，固定并发在两种机器上都不合适 ——
 * 低核机器上开太多会卡住前台，高核机器上开太少又浪费。这里给出一份「当前机器有多忙」
 * 的实时快照，队列按它收缩/放开；设置页把它显示出来，用户能看见「为什么现在慢」。
 *
 * 口径（不做假）：
 * - CPU 使用率来自 os.cpus() 两次采样的差分。Windows 上 loadavg 恒为 0，不用它。
 * - 事件循环延迟来自 perf_hooks 的 monitorEventLoopDelay；它衡量的是「服务进程被
 *   CPU 拖住了多久」，不是系统级指标，界面上要写清楚。
 * - 显存 / GPU 利用率需要厂商 SDK，这里不编：只报「模型跑在哪块设备上」（orth）。
 */
import os from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const MB = 1048576;

/* ------------------------------ CPU 采样 ------------------------------ */

function cpuTimes() {
  const cpus = os.cpus() || [];
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    const t = c?.times;
    if (!t) continue;
    idle += Number(t.idle) || 0;
    total += (Number(t.user) || 0) + (Number(t.nice) || 0) + (Number(t.sys) || 0) + (Number(t.idle) || 0) + (Number(t.irq) || 0);
  }
  return { idle, total };
}

/** @type {{ idle: number, total: number, at: number } | null} */
let prevCpu = null;
/** @type {{ percent: number, at: number }} */
let lastPercent = { percent: 0, at: 0 };
/** 采样间隔下限：两个请求挨着来的时候，差分窗口太短会算出跳变 */
const MIN_SAMPLE_MS = 400;

/** 整机 CPU 使用率（0-100）。采样窗口不足时返回上一次的值 */
export function cpuPercent() {
  const now = Date.now();
  const cur = cpuTimes();
  const prev = prevCpu;
  if (!prev) {
    // 第一次调用只有基线，没有可比对的窗口
    prevCpu = { ...cur, at: now };
    return 0;
  }
  /**
   * 采样窗口不足（两个请求挨着来）：沿用上一次的值，而且**不更新基线**。
   * 以前这里先把 prevCpu 覆盖掉再判窗口，于是窗口一直停在亚毫秒级，
   * lastPercent.at 为 0 时还会跳过下限校验，算出随机的百分比。
   */
  if (now - prev.at < MIN_SAMPLE_MS) return lastPercent.at ? lastPercent.percent : 0;
  prevCpu = { ...cur, at: now };
  const dt = cur.total - prev.total;
  const di = cur.idle - prev.idle;
  if (dt <= 0) return lastPercent.at ? lastPercent.percent : 0;
  const pct = Math.max(0, Math.min(100, Math.round((1 - di / dt) * 100)));
  lastPercent = { percent: pct, at: now };
  return pct;
}

/* --------------------------- 事件循环延迟 --------------------------- */

const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
let lastLoopReset = Date.now();

function loopStats() {
  // 窗口太长时 mean 会被历史拖平、max 会一直是开机以来的尖峰：按分钟重置一次
  const now = Date.now();
  if (now - lastLoopReset > 60_000) {
    loopDelay.reset();
    lastLoopReset = now;
  }
  // 直方图刚 enable、一个样本都没有时 mean/max 是 NaN：不要让 NaN 一路流到前端
  const toMs = (ns) => {
    const n = Number(ns);
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.round((n / 1e6) * 10) / 10;
  };
  return {
    meanMs: toMs(loopDelay.mean),
    maxMs: toMs(loopDelay.max),
    p99Ms: toMs(loopDelay.percentile(99)),
  };
}

/* ----------------------------- 负载等级 ----------------------------- */

/** @type {'idle' | 'normal' | 'busy' | 'hot'} */
let level = 'normal';
let levelAt = 0;

function memUsedPercent() {
  const total = Number(os.totalmem()) || 0;
  const free = Number(os.freemem()) || 0;
  return total > 0 ? Math.round(((total - free) / total) * 100) : 0;
}

/** 每 3 秒最多重算一次等级：轮询频繁也不该把采样窗口打碎 */
export function loadLevel() {
  const now = Date.now();
  if (levelAt && now - levelAt < 3000) return level;
  levelAt = now;
  const cpu = cpuPercent();
  const mem = memUsedPercent();
  if (cpu >= 85 || mem >= 92) level = 'hot';
  else if (cpu >= 65 || mem >= 85) level = 'busy';
  else if (cpu >= 30) level = 'normal';
  else level = 'idle';
  return level;
}

/** 自动调优开关（设置里关闭后，所有队列恢复固定并发） */
let autoTune = true;
export function setAutoTune(on) {
  autoTune = !!on;
}
export function isAutoTune() {
  return autoTune;
}

/**
 * 按当前负载收放并发。
 * @param {number} base 基准并发
 * @param {{ min?: number, max?: number }} [opts]
 */
export function tunedConcurrency(base, opts = {}) {
  const b = Math.max(1, Math.round(base));
  const min = Math.max(1, opts.min ?? 1);
  const max = Math.max(min, opts.max ?? b);
  if (!autoTune) return b;
  const lv = loadLevel();
  const factor = lv === 'hot' ? 0.5 : lv === 'busy' ? 0.75 : lv === 'idle' ? 1.5 : 1;
  return Math.max(min, Math.min(max, Math.round(b * factor)));
}

/* ------------------------------ 快照 ------------------------------ */

/** 一份可下发给前端的实时快照（不触发 PowerShell 等重探测） */
export function perfSnapshot() {
  const mem = process.memoryUsage();
  const total = Number(os.totalmem()) || 0;
  const free = Number(os.freemem()) || 0;
  const cpus = os.cpus() || [];
  return {
    ts: Date.now(),
    cpu: {
      percent: cpuPercent(),
      cores: cpus.length,
      model: String(cpus[0]?.model || '').trim() || '未知处理器',
      speedMHz: Math.round(Number(cpus[0]?.speed) || 0),
      arch: process.arch,
      platform: process.platform,
    },
    mem: {
      totalMB: Math.round(total / MB),
      freeMB: Math.round(free / MB),
      usedPercent: total > 0 ? Math.round(((total - free) / total) * 100) : 0,
      /** 服务进程自身占用（RSS），不等于整机 */
      processRssMB: Math.round((Number(mem.rss) || 0) / MB),
      heapUsedMB: Math.round((Number(mem.heapUsed) || 0) / MB),
    },
    eventLoop: loopStats(),
    level: loadLevel(),
    autoTune,
    uptimeSec: Math.round(process.uptime()),
  };
}

/** 单测用：把内部采样状态清掉 */
export function resetPerfSampling() {
  prevCpu = null;
  lastPercent = { percent: 0, at: 0 };
  level = 'normal';
  levelAt = 0;
}
