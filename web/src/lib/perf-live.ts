import { useEffect, useState } from 'react';
import { api } from '../api';
import type { PerfSnapshot } from '../types';

/**
 * 实时性能快照（/api/perf/live）的共享轮询。
 *
 * 为什么共享：状态栏常驻显示 CPU/内存，设置页也要同一份数据。各自起一个
 * 2-3 秒的定时器就是双份请求；这里做成模块级单例，谁订阅谁拿缓存，最后一个
 * 订阅者走了才停表。窗口不可见时跳过请求（最小化到托盘的用户不该被白耗电）。
 *
 * 口径与设置页一致：CPU/内存是整机，进程 RSS 另行标注。
 */

const DEFAULT_MS = 3000;

type Listener = (snap: PerfSnapshot | null, err: string) => void;

const listeners = new Set<Listener>();
/** 每个订阅者要求的刷新间隔：按最小值轮询 */
const intervals = new Map<Listener, number>();
let snapshot: PerfSnapshot | null = null;
let lastError = '';
let timer: number | null = null;
/** 连续失败次数：服务没起来时按指数退避，别每 3 秒刷一条代理错误 */
let failStreak = 0;
/** 主进程明确报告服务已挂：彻底停表，等它恢复再打 */
let offline = false;
/** 调度锁：一条链在跑时不许再开第二条（两条链会互相覆盖 timer 句柄，卸载时只能清掉一条） */
let inFlight = false;

function currentInterval() {
  let ms = DEFAULT_MS;
  for (const v of intervals.values()) ms = Math.min(ms, v);
  return Math.max(500, ms);
}

async function tick() {
  if (offline || !listeners.size) {
    timer = null;
    return;
  }
  // 已经在跑：让那条链自己去排下一次，这里直接退出（不再 setTimer）
  if (inFlight) return;
  inFlight = true;
  timer = null;
  try {
    if (!document.hidden) {
      try {
        snapshot = await api.perfLive();
        lastError = '';
        failStreak = 0;
      } catch (err) {
        lastError = (err as Error).message;
        failStreak += 1;
      }
      for (const fn of listeners) fn(snapshot, lastError);
    }
  } finally {
    inFlight = false;
    // 间隔按「当前所有订阅者的最小值」重算：以前只取过一次 min，进过设置页后
    // 就永久高频轮询，再也回不到 3 秒
    // 失败退避：3s → 6s → … → 30s；服务恢复后第一次成功立刻回到正常间隔
    const backoff = failStreak ? Math.min(30_000, currentInterval() * 2 ** Math.min(failStreak, 4)) : 0;
    const delay = Math.max(currentInterval(), backoff);
    timer = listeners.size ? window.setTimeout(tick, delay) : null;
  }
}

/** 主进程报告服务挂了/恢复：停表/复表，避免离线时对 /api/perf/live 狂发请求 */
export function setPerfOffline(dead: boolean) {
  offline = dead;
  if (dead) {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    return;
  }
  failStreak = 0;
  if (listeners.size && !inFlight && timer === null) timer = window.setTimeout(tick, 0);
}

export function usePerfSnapshot(ms = DEFAULT_MS) {
  const [state, setState] = useState<{ snap: PerfSnapshot | null; err: string }>({
    snap: snapshot,
    err: lastError,
  });

  useEffect(() => {
    const fn: Listener = (snap, err) => setState({ snap, err });
    listeners.add(fn);
    intervals.set(fn, ms);
    if (snapshot) setState({ snap: snapshot, err: lastError });
    // 有链在跑时不插队：它结束时会用新间隔排下一次；否则立刻按新间隔重排
    if (!inFlight) {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(tick, 0);
    }
    return () => {
      listeners.delete(fn);
      intervals.delete(fn);
      if (!listeners.size && !inFlight && timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
  }, [ms]);

  return state;
}
