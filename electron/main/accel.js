// @ts-check
/**
 * 启动期的 Chromium 图形加速开关。
 *
 * 为什么放在主进程模块里、而不是"设置页直接改"：
 * app.disableHardwareAcceleration() 与 commandLine.appendSwitch() 只允许在
 * app ready 之前调用，之后调用一律无效（不报错，静默忽略）。设置页保存的
 * performance 配置由服务端写成 <用户数据>/data/perf-flags.json，这里在 ready 前同步读。
 *
 * 口径：默认开启（Electron 本来也默认开硬件加速），额外打开 GPU 光栅化与零拷贝，
 * 让灯箱大图缩放、瀑布流滚动更多走显卡合成。关闭时不加任何开关，
 * 直接 disableHardwareAcceleration —— 老显卡/远程桌面下这是唯一稳的逃生口。
 */
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

/** 与服务端 server/lib/accel-flags.js 保持同一路径规则 */
export function accelFlagsPath() {
  const root = process.env.TUKU_USER_DATA || process.cwd();
  return path.join(root, 'data', 'perf-flags.json');
}

/** 读盘失败/损坏一律当作默认开启（不能因为一个小文件坏掉就把显卡加速关死） */
export function readAccelFlags() {
  try {
    const parsed = JSON.parse(fs.readFileSync(accelFlagsPath(), 'utf8'));
    return {
      gpuAccel: parsed?.gpuAccel !== false,
      autoTune: parsed?.autoTune !== false,
      cpuThreads: Math.max(0, Math.min(32, Number(parsed?.cpuThreads) || 0)),
    };
  } catch {
    return { gpuAccel: true, autoTune: true, cpuThreads: 0 };
  }
}

/**
 * 在 app ready 之前调用一次。
 * @returns {{ gpu: boolean, reason: string }}
 */
export function applyAccelerationFlags() {
  const flags = readAccelFlags();
  if (!flags.gpuAccel) {
    app.disableHardwareAcceleration();
    return { gpu: false, reason: '设置里关闭了硬件加速（下次启动生效）' };
  }
  // GPU 光栅化：把缩放/模糊/合成交给显卡，灯箱缩放与瀑布流滚动收益最明显
  app.commandLine.appendSwitch('enable-gpu-rasterization');
  // 零拷贝：视频封面与 canvas 贴图少一次内存拷贝
  app.commandLine.appendSwitch('enable-zero-copy');
  return { gpu: true, reason: '已开启硬件加速 + GPU 光栅化' };
}
