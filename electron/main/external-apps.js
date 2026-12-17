// @ts-check
/**
 * 一键用外部软件打开素材：Photoshop / Lightroom / 系统默认应用。
 *
 * 设计取舍：
 * - 路径一律先过白名单（调用方在 ipc-app 里已做），这里只负责找程序和启动。
 * - 找不到已安装的程序时**明确报错**，而不是悄悄退回系统默认打开 —— 用户点
 *   「在 Photoshop 中打开」结果弹出了画图，比直接告诉他没装更糟。
 * - 启动用 spawn detached + unref：PS/LR 是长驻进程，不能占着本应用的事件循环。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { shell } from 'electron';

/** 候选可执行文件：返回第一个真实存在的；都没有则返回 null */
function firstExisting(candidates) {
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch {
      /* 忽略单个候选的读取异常 */
    }
  }
  return null;
}

/** 把一个目录下的版本子目录按名称倒序展开（PS2026 > PS2025），拼出 exe 候选 */
function versioned(root, pattern, exe) {
  const out = [];
  try {
    const dirs = fs
      .readdirSync(root)
      .filter((d) => pattern.test(d))
      .sort()
      .reverse();
    for (const d of dirs) out.push(path.join(root, d, exe));
  } catch {
    /* 目录不存在 */
  }
  return out;
}

/** macOS：/Applications 下既有裸 .app，也有「Adobe Photoshop 2026/Adobe Photoshop 2026.app」这种版本目录 */
function macApps(root, pattern) {
  const out = [];
  try {
    const entries = fs.readdirSync(root).filter((d) => pattern.test(d)).sort().reverse();
    for (const d of entries) {
      const full = path.join(root, d);
      if (d.endsWith('.app')) {
        out.push(full);
        continue;
      }
      try {
        for (const sub of fs.readdirSync(full).filter((n) => n.endsWith('.app'))) out.push(path.join(full, sub));
      } catch {
        /* 单项读不了不影响其余候选 */
      }
    }
  } catch {
    /* 目录不存在 */
  }
  return out;
}

function photoshopCandidates() {
  if (process.platform === 'darwin') {
    return macApps('/Applications', /^Adobe Photoshop/);
  }
  const roots = [process.env['ProgramFiles'], process.env['ProgramFiles(x86)']].filter(Boolean);
  const out = [];
  for (const r of roots) {
    out.push(...versioned(path.join(r, 'Adobe'), /^Adobe Photoshop/, 'Photoshop.exe'));
  }
  return out;
}

function lightroomCandidates() {
  if (process.platform === 'darwin') {
    return [
      '/Applications/Adobe Lightroom Classic/Adobe Lightroom Classic.app',
      '/Applications/Adobe Lightroom.app',
    ];
  }
  const roots = [process.env['ProgramFiles'], process.env['ProgramFiles(x86)']].filter(Boolean);
  const out = [];
  for (const r of roots) {
    const adobe = path.join(r, 'Adobe');
    out.push(
      ...versioned(adobe, /^Adobe Lightroom Classic/, 'Lightroom.exe'),
      ...versioned(adobe, /^Adobe Lightroom(?! Classic)/, 'Lightroom.exe'),
      path.join(adobe, 'Adobe Lightroom Classic', 'Lightroom.exe')
    );
  }
  return out;
}

/** 启动外部程序；mac 的 .app 走 `open -a`，Windows 直接 spawn exe */
function launch(exe, filePath) {
  const isMacApp = process.platform === 'darwin' && exe.endsWith('.app');
  const child = isMacApp
    ? spawn('open', ['-a', exe, filePath], { detached: true, stdio: 'ignore' })
    : spawn(exe, [filePath], { detached: true, stdio: 'ignore' });
  child.unref();
}

const FINDERS = {
  photoshop: { label: 'Photoshop', candidates: photoshopCandidates },
  lightroom: { label: 'Lightroom', candidates: lightroomCandidates },
};

/**
 * @param {string} filePath 已确认存在的素材绝对路径
 * @param {string} app 'default' | 'photoshop' | 'lightroom'
 */
export async function openWithApp(filePath, app) {
  if (app === 'default') {
    const err = await shell.openPath(filePath);
    return err ? { ok: false, error: err } : { ok: true };
  }
  const finder = FINDERS[app];
  if (!finder) return { ok: false, error: `不支持的外部应用：${app}` };
  const exe = firstExisting(finder.candidates());
  if (!exe) {
    return {
      ok: false,
      error: `未检测到已安装的 ${finder.label}，可改用「默认应用打开」或先在系统里安装。`,
    };
  }
  try {
    launch(exe, filePath);
    return { ok: true, app, exe };
  } catch (e) {
    return { ok: false, error: `启动 ${finder.label} 失败：${e?.message || e}` };
  }
}
