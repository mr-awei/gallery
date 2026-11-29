#!/usr/bin/env node
/**
 * 开发模式服务端守护进程。
 *
 * `npm run dev` / `dev:web` 以前直接 `node server/index.js`：显卡后端原生崩溃时
 * 服务进程被系统打死（0xC0000005），Vite 还活着，于是一屏 ECONNREFUSED，
 * 用户只能手动重启整个 dev。这里接管子进程：
 *  - 原生崩溃 → 写 device-state（noAutoRetry）+ 强制 TUKU_FORCE_CPU=1 重启
 *  - 普通退出 → 退避重启，连续崩也保持可用
 *  - 重启后 touch web/index.html，让 Vite 触发整页刷新（前端不用手动重试）
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appVersion,
  crashText,
  defaultUserRoot,
  isNativeCrashCode,
  statePath,
  writeDeviceState,
} from '../server/lib/device-state.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_HTML = path.join(ROOT, 'web', 'index.html');
const RESTART_WINDOW = 60_000;
const MAX_RESTARTS = 5;

let child = null;
let stopping = false;
let forceCpu = false;
let restarts = [];
let timer = null;

function touchFrontend() {
  try {
    const now = new Date();
    fs.utimesSync(INDEX_HTML, now, now);
  } catch {
    /* 没有 web/index.html（纯服务端启动）时忽略 */
  }
}

function nextDelay() {
  const now = Date.now();
  restarts = restarts.filter((t) => now - t < RESTART_WINDOW);
  restarts.push(now);
  if (restarts.length > MAX_RESTARTS) return 10_000;
  return [500, 1500, 3000, 5000][Math.min(restarts.length - 1, 3)];
}

function start() {
  const env = { ...process.env, ...(forceCpu ? { TUKU_FORCE_CPU: '1' } : {}) };
  child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, stdio: 'inherit', env });
  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) return;
    if (isNativeCrashCode(code) && !forceCpu) {
      forceCpu = true;
      const userRoot = defaultUserRoot();
      writeDeviceState(userRoot, {
        gpuDisabled: true,
        noAutoRetry: true,
        code,
        version: appVersion(),
        reason: `开发模式服务进程 ${crashText(code)} 原生崩溃，已强制 CPU 重启`,
        at: new Date().toISOString(),
      });
      console.error(`[dev-server] 判定为显卡原生崩溃（${crashText(code)}），强制 CPU 重启`);
      console.error(`[dev-server] 状态文件：${statePath(userRoot)}（确认与显卡无关可删除后重启）`);
    }
    const delay = nextDelay();
    if (restarts.length >= MAX_RESTARTS) {
      console.error(
        `[dev-server] 连续 ${restarts.length} 次启动失败，已停止自动重启。` +
          '请检查 3001 端口是否被另一个实例占用（结束残留 node 进程）或查看 server 日志后重新运行 npm run dev。'
      );
      return;
    }
    console.warn(`[dev-server] 服务退出（${code ?? signal}），${delay}ms 后自动重启`);
    const nativeCrash = isNativeCrashCode(code);
    timer = setTimeout(() => {
      timer = null;
      // 只在真崩溃/前几次重启时刷前端；端口占用这类反复失败别把用户页面一直重载
      if (nativeCrash || restarts.length <= 2) touchFrontend();
      start();
    }, delay);
  });
}

function shutdown() {
  stopping = true;
  if (timer) clearTimeout(timer);
  if (child) child.kill('SIGTERM');
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

console.info('[dev-server] 启动服务端（崩溃后自动重启并刷新前端）');
start();
