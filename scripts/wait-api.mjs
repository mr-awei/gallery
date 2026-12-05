#!/usr/bin/env node
/**
 * 等后端端口起来，再 spawn 后面的命令。给 `npm run dev` / `dev:web` 用：
 *
 *   node scripts/wait-api.mjs -- vite
 *   node scripts/wait-api.mjs -- electron . --dev-url=http://localhost:5173
 *
 * 为什么要有这一步：服务端启动要开库、建索引（上千张图要一两秒），而 Vite 和窗口几乎立刻
 * 就绪；页面一加载并发打十几个 /api，代理逐个打 ECONNREFUSED 堆栈，启动瞬间看着像崩了。
 * 探一下 3001 端口（TUKU_API_PROXY 可覆盖）再拉起来，启动日志就干净了。
 * 超时也照常继续启动：真起不来时该看的是 server 日志，不该卡死在这里。
 */
import { spawn } from 'node:child_process';
import net from 'node:net';

const sep = process.argv.indexOf('--');
const cmd = sep > 0 ? process.argv.slice(sep + 1) : [];
if (!cmd.length) {
  console.error('用法：node scripts/wait-api.mjs -- <命令…>');
  process.exit(2);
}

const apiUrl = new URL(process.env.TUKU_API_PROXY || 'http://localhost:3001');
const host = apiUrl.hostname || '127.0.0.1';
const port = Number(apiUrl.port) || 3001;

/** 单次 TCP 探测：连上就算后端在监听（不关心鉴权/健康检查的返回值） */
function probe() {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (v) => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(1200);
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.once('timeout', () => done(false));
  });
}

const startedAt = Date.now();
let ready = false;
while (Date.now() - startedAt < 60_000) {
  if (await probe()) {
    ready = true;
    break;
  }
  await new Promise((r) => setTimeout(r, 250));
}
if (ready) console.info(`[wait-api] 后端已就绪（${((Date.now() - startedAt) / 1000).toFixed(1)}s）`);
else console.warn('[wait-api] 等后端超时，仍继续启动；起不来看 server 日志');

const child = spawn(cmd.join(' '), { stdio: 'inherit', shell: true });
/** Windows 上 shell 包了一层 cmd.exe：只 kill 它会把 vite / electron 留成孤儿，按进程树收拾 */
function stop() {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
  }
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, stop);
child.on('exit', (code, signal) => process.exit(signal ? 0 : code ?? 1));
