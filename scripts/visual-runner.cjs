/**
 * 视觉回归的截图器（Electron 主进程）。
 *
 * 为什么用 Electron 而不是再装一套 Playwright/Puppeteer：
 * 项目本身就依赖 Electron，截图能力（capturePage）已经在本机，零新增依赖、零下载浏览器。
 * 编排/比对在 scripts/visual-regression.mjs，这里只负责「打开固定页面 → 截图 → 落盘」。
 */
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');

const OUT = process.env.VISUAL_OUT || '';
const FILES = JSON.parse(process.env.VISUAL_FILES || '[]');
const WIDTH = Number(process.env.VISUAL_WIDTH || 1280);
const HEIGHT = Number(process.env.VISUAL_HEIGHT || 800);

// 关掉硬件加速与缩放差异：同一台机器上两次截图必须逐像素一致
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('force-device-scale-factor', '1');

app.whenReady().then(async () => {
  if (!OUT || !FILES.length) throw new Error('缺少 VISUAL_OUT / VISUAL_FILES');
  await fs.mkdir(OUT, { recursive: true });
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    show: false,
    frame: false,
    backgroundColor: '#0b0b12',
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.setContentSize(WIDTH, HEIGHT);

  for (const file of FILES) {
    await win.loadFile(file);
    // 字体与图片都就绪再截，否则会截到「字体替换前」或半张图
    await win.webContents.executeJavaScript(`(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map((img) => (img.complete
        ? null
        : new Promise((resolve) => { img.onload = img.onerror = resolve; }))));
      return true;
    })()`);
    // 给布局与合成器一帧以上的稳定时间（动画/过渡在 fixture 里已禁用）
    await new Promise((resolve) => setTimeout(resolve, 150));
    const shot = await win.webContents.capturePage();
    await fs.writeFile(path.join(OUT, `${path.basename(file, '.html')}.png`), shot.toPNG());
  }

  win.destroy();
  app.quit();
}).catch((err) => {
  console.error('[visual] 截图失败：', err?.message || err);
  app.exit(1);
});
