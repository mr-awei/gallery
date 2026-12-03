import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { cleanPinned, mergePinned, type PinnedMap } from './pinned-core';

/**
 * 「工具栏自定义」的持久化：存服务端设置（ui.pinned，global.db），localStorage 只做兜底。
 *
 * 为什么改：桌面端页面是 http://127.0.0.1:<随机端口>，localStorage 按 origin 隔离。
 * 每次升级安装包后服务进程换了端口，浏览器就把新页面当成另一个站点，
 * 工具栏配置永远回到默认 —— 用户看到的就是「每次升级都要重新设置」。
 * 服务端设置跟着数据目录走，和端口、origin 无关。
 */
const PREFIX = 'tuku.toolbar.';

type Listener = () => void;

const listeners = new Set<Listener>();
/** 服务端值；null = 还没拿到（此时读 localStorage，保证首屏不闪默认） */
let remote: PinnedMap | null = null;
/** 服务端回来之前读到的本地值 / 用户新改的值，用于迁移与合并 */
const local: PinnedMap = {};
/** 用户在服务端回来之前就改过的项：不能被迟到的旧值盖掉 */
const touched = new Set<string>();
let dirty = false;
let hydrateStarted = false;
let saveTimer: number | undefined;

function notify() {
  listeners.forEach((fn) => fn());
}

function readLocal(name: string): string[] | null {
  try {
    return cleanPinned(JSON.parse(localStorage.getItem(PREFIX + name) || 'null'));
  } catch {
    return null;
  }
}

function writeLocal(name: string, keys: string[]) {
  try {
    localStorage.setItem(PREFIX + name, JSON.stringify(keys));
  } catch {
    /* 隐私模式 / 配额满：服务端那份才是权威，忽略即可 */
  }
}

/** 250ms 去抖：一次自定义会连续触发多次保存，合并成一次 PUT */
function flush() {
  if (!dirty || !remote) return;
  const snapshot = { ...remote };
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    dirty = false;
    // 失败不弹错：界面已经按新值渲染，下次改动会再试一次
    api.saveSettings({ ui: { pinned: snapshot } }).catch(() => {
      dirty = true;
    });
  }, 250);
}

/** 首次使用时异步拉一次服务端值；失败就继续用本地兜底，下次再试 */
function hydrate() {
  if (hydrateStarted) return;
  hydrateStarted = true;
  api
    .settings()
    .then((settings) => {
      const stored = settings?.ui?.pinned || {};
      const merged = mergePinned(stored, local);
      // 用户已经改过的项优先，避免「点完保存、请求回来又被旧值覆盖」
      for (const name of touched) {
        if (local[name]) merged[name] = local[name];
      }
      remote = merged;
      dirty = Object.keys(local).some((name) => touched.has(name) || !(name in stored));
      notify();
      flush();
    })
    .catch(() => {
      hydrateStarted = false; // 服务还没起来：下次挂载再试
    });
}

export function loadPinned(name: string, defaults: string[]): string[] {
  if (remote && name in remote) return remote[name];
  const stored = readLocal(name);
  if (!stored) return defaults;
  // 记下来：服务端没有这份配置时要迁移上去
  local[name] = stored;
  return stored;
}

export function savePinned(name: string, keys: string[]): void {
  writeLocal(name, keys);
  local[name] = keys;
  touched.add(name);
  if (remote) remote = { ...remote, [name]: keys };
  dirty = true;
  // 拉取失败过（服务启动中）时，用户一改设置就再试一次，不必等下次挂载
  hydrate();
  if (remote) flush();
  notify();
}

/** pinned 列表 + 写穿透；同一个 key 在多个组件里用到时用事件广播同步 */
export function usePinnedActions(name: string, defaults: string[]) {
  const [pinned, setPinned] = useState<string[]>(() => loadPinned(name, defaults));

  useEffect(() => {
    hydrate();
    const sync = () => setPinned(loadPinned(name, defaults));
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
    // defaults 是字面量数组，比较长度 + 内容即可，避免每次渲染重置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, defaults.join('|')]);

  const update = useCallback(
    (keys: string[]) => {
      savePinned(name, keys);
      setPinned(keys);
      listeners.forEach((fn) => fn());
    },
    [name]
  );

  return [pinned, update] as const;
}
