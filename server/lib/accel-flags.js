// @ts-check
/**
 * 加速开关的「盘上小纸条」。
 *
 * 为什么需要：Chromium 的硬件加速开关（app.disableHardwareAcceleration /
 * appendSwitch）必须在 app ready **之前**调用，而那时 SQLite 还没打开、设置读不到。
 * 主进程也不能直接读库（SQLite 只能有一个属主进程）。
 *
 * 所以设置页保存 performance 配置时，顺手写一份 <用户数据>/data/perf-flags.json；
 * 主进程在模块顶层同步读它，下一次启动即生效。文件很小、无敏感信息。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.js';

export const ACCEL_FLAGS_FILE = path.join(DATA_DIR, 'perf-flags.json');

/**
 * 只把「启动期需要」的字段落盘，别把整份设置搬过来。
 * @param {{ autoTune?: boolean, gpuAccel?: boolean, cpuThreads?: number } | undefined} perf
 */
export function writeAccelFlags(perf) {
  if (!perf || typeof perf !== 'object') return false;
  const data = {
    version: 1,
    gpuAccel: perf.gpuAccel !== false,
    autoTune: perf.autoTune !== false,
    cpuThreads: Math.max(0, Math.min(32, Number(perf.cpuThreads) || 0)),
    at: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(path.dirname(ACCEL_FLAGS_FILE), { recursive: true });
    fs.writeFileSync(ACCEL_FLAGS_FILE, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.warn('[perf] 写入加速开关失败：', err instanceof Error ? err.message : err);
    return false;
  }
}

/** 主进程与服务进程共用的读取口径：文件不存在/损坏一律当作「默认开启」 */
export function readAccelFlags() {
  try {
    const parsed = JSON.parse(fs.readFileSync(ACCEL_FLAGS_FILE, 'utf8'));
    return {
      gpuAccel: parsed?.gpuAccel !== false,
      autoTune: parsed?.autoTune !== false,
      cpuThreads: Math.max(0, Math.min(32, Number(parsed?.cpuThreads) || 0)),
    };
  } catch {
    return { gpuAccel: true, autoTune: true, cpuThreads: 0 };
  }
}
