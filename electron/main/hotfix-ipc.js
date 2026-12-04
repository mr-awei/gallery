// @ts-check
/**
 * 交互原则：**全自动、零安装、不打扰**。
 * 热更只替换 web/server 的裸文件，不碰安装包、不弹安装器、不要求用户点「立即生效」；
 * 下载验签通过后由主进程在后台停服 → 换入 → 用新文件重启 → 重载窗口，
 * 只有真正生效后才弹一条提示。失败则自动退回内置版本并如实告知。
 */
import { app, dialog } from 'electron';
import { getSettingsSnapshot } from '../settings-cache.js';
import { hotfix } from './hotfix-runtime.js';
import { handleIpc } from './ipc-base.js';
import { applyHotfixNow } from './service.js';
import { showToastBanner } from './toast.js';

/** 首次检查延后：别和应用启动抢 IO/带宽 */
const FIRST_DELAY = 8000;
/** 一轮没结果（无更新 / 失败）后的复查间隔 */
const IDLE_DELAY = 4 * 60 * 60 * 1000;

let timer = /** @type {NodeJS.Timeout | null} */ (null);
let running = false;

function schedule(delay) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    void tick();
  }, delay);
  timer.unref?.();
}

async function tick() {
  try {
    await runCheck({ manual: false });
  } finally {
    schedule(IDLE_DELAY);
  }
}

/**
 * 检查一次。manual=true 时不看「启动时自动检查」开关（手动点击必须有效）。
 * @returns {Promise<{updated: boolean, applied?: boolean, seq?: number, notes?: string, error?: string}>}
 */
async function runCheck({ manual }) {
  if (running) return { updated: false, error: '正在检查' };
  const st = hotfix().state();
  if (!st.enabled) return { updated: false, error: '未配置热更公钥' };
  const prefs = getSettingsSnapshot();
  // 「自动检查」开关只管要不要联网去看；不再有「只下载不生效 / 手动生效」的模式
  if (!manual && prefs.autoUpdateCheck === false) return { updated: false, error: '已关闭自动检查' };
  running = true;
  try {
    const res = await hotfix().check();
    if (!res.updated) return res;
    // 后台自动替换文件：停服 → 换入 → 用新文件重启 → 所有窗口重载
    const applied = await applyHotfixNow();
    if (!applied.applied) {
      showToastBanner('热更未生效', `#${res.seq} 已退回内置版本${applied.error ? `（${applied.error}）` : ''}`);
      return { ...res, applied: false, error: applied.error || '换入失败' };
    }
    // 只在完成后提示：用户不需要手动安装，也不需要重启
    showToastBanner(
      '热更已完成',
      `#${res.seq} 已在后台自动替换文件并生效${res.notes ? `：${res.notes}` : ''}`
    );
    return { ...res, applied: true };
  } catch (err) {
    // 网络抖动是常态：只记日志，绝不弹窗
    console.warn('[hotfix] 检查失败：', err?.message || err);
    return { updated: false, error: String(err?.message || err) };
  } finally {
    running = false;
  }
}

/** 启动后台检查（只挂一次）。开发模式跳过：别去下正式热更包，也别污染 userData */
export function startHotfixCheck() {
  if (!app.isPackaged) return;
  if (timer) return;
  schedule(FIRST_DELAY);
}

export function stopHotfixCheck() {
  if (timer) clearTimeout(timer);
  timer = null;
}

export function registerHotfixIpc() {
  handleIpc('hotfix-state', () => ({
    ...hotfix().state(),
    apply: getSettingsSnapshot().hotfixApply || 'next',
  }));

  handleIpc('hotfix-check', async () => {
    const res = await runCheck({ manual: true });
    if (res.updated) {
      return {
        ok: true,
        updated: true,
        applied: !!res.applied,
        seq: res.seq,
        notes: res.notes || '',
        error: res.error || '',
      };
    }
    return { ok: false, updated: false, error: res.error || '已是最新' };
  });

  // 保留通道给旧版渲染层调用；新界面不再有「手动生效」按钮
  handleIpc('hotfix-apply', () => applyHotfixNow());

  /** 完全断网时的后路：用户从群文件/U 盘拿到 zip，导入同样要过验签 */
  handleIpc('hotfix-import', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: '导入热更包',
      filters: [{ name: '热更包', extensions: ['zip'] }],
      properties: ['openFile'],
    });
    const file = filePaths?.[0];
    if (canceled || !file) return { ok: false, error: '已取消' };
    const res = await hotfix().importZip(file);
    if (!res.updated) return { ok: false, error: res.error };
    // 离线导入同样后台自动换入，不再让用户多点一次「立即生效」
    const applied = await applyHotfixNow();
    if (!applied.applied) return { ok: false, error: applied.error || res.error || '换入失败' };
    showToastBanner('热更已完成', `#${res.seq} 已在后台自动替换文件并生效`);
    return { ok: true, applied: true, seq: res.seq, notes: res.notes };
  });
}
