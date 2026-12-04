// 格式转换集成测试：真实 ImageMagick + 临时数据库，覆盖副本入库 / 同源副本复用 / 覆盖写回 / 跳过。
//
// 为什么单独一个文件：它会在导入时把 TUKU_USER_DATA 钉到临时目录，
// 必须在任何 server 模块之前执行，不能和其它单测共享进程。
// 没有 ImageMagick 的环境（CI 未跑 fetch:magick）整组 skip，不会让测试红。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const USER_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-conv-it-'));
process.env.TUKU_USER_DATA = USER_ROOT;
process.env.TUKU_PACKAGED = '0';

const sharp = (await import('sharp')).default;
const { detect } = await import('../server/lib/imagemagick.js');
const lib = await import('../server/library.js');
const { db } = await import('../server/db.js');
const { convertImage, estimateOutputBytes } = await import('../server/lib/convert.js');
const { getFormat } = await import('../server/lib/convert-formats.js');

const magick = await detect();
const t = magick.available ? test : test.skip;

const W = 800;
const H = 600;
const raw = Buffer.alloc(W * H * 4);
for (let i = 0; i < W * H; i++) {
  raw[i * 4] = i % 251;
  raw[i * 4 + 1] = (i * 7) % 253;
  raw[i * 4 + 2] = (i * 13) % 249;
  raw[i * 4 + 3] = i % 5 === 0 ? 96 : 255;
}
const png = await sharp(raw, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer();

/** @type {number} */
let sourceId = 0;
/** @type {any} */
let firstCopy = null;

t('副本转换：入库、mime / 扩展名 / 尺寸正确，缩略图能生成', async () => {
  const ing = await lib.ingest({
    buffer: png,
    title: '集成样本.png',
    source: 'test',
    copyToStorage: true,
    skipQuality: true,
    skipPhashDupe: true,
  });
  assert.ok(ing.ok, `入库失败：${ing.reason || ''}`);
  sourceId = Number(ing.id);

  firstCopy = await convertImage(sourceId, { to: 'bmp', mode: 'copy' });
  assert.equal(firstCopy.ok, true);
  assert.ok(firstCopy.newId, '副本应登记为新素材');

  const row = lib.getImage(firstCopy.newId);
  assert.equal(row.mime, 'image/bmp');
  assert.match(row.abs_path, /\.bmp$/);
  assert.equal(row.width, W);
  assert.equal(row.height, H);
  assert.ok(fs.statSync(row.abs_path).size > 0);

  // BMP 是 sharp 读不了的格式：这里的缩略图一定要落到 ImageMagick 兜底
  const thumb = await lib.ensureThumb(firstCopy.newId, row.abs_path);
  assert.ok(thumb && fs.existsSync(thumb), '缩略图未生成');
  assert.equal((await sharp(thumb).metadata()).format, 'jpeg');
});

t('同源同格式再转一次：复用已有副本，不产生 -1 / -2', async () => {
  assert.ok(sourceId, '前置用例未完成');
  const again = await convertImage(sourceId, { to: 'bmp', mode: 'copy' });
  assert.equal(again.ok, true);
  assert.equal(again.reused, true);
  assert.equal(again.newId, firstCopy.newId);

  const base = path.basename(firstCopy.path);
  const count = db.prepare('SELECT COUNT(*) AS c FROM images WHERE abs_path LIKE ?').get(`%${base}`).c;
  assert.equal(count, 1, '不应新增同源副本记录');
});

t('副本可指定保存位置：写到自选目录，同一位置再转复用', async () => {
  assert.ok(sourceId, '前置用例未完成');
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-conv-out-'));
  try {
    const r = await convertImage(sourceId, { to: 'tiff', mode: 'copy', outDir });
    assert.equal(r.ok, true);
    assert.equal(path.dirname(path.resolve(r.path)), path.resolve(outDir), '副本应落在自选目录');
    assert.ok(fs.statSync(r.path).size > 0);

    const again = await convertImage(sourceId, { to: 'tiff', mode: 'copy', outDir });
    assert.equal(again.reused, true, '同一位置再转应复用，不堆 -1');
    assert.equal(again.path, r.path);
  } finally {
    await fsp.rm(outDir, { recursive: true, force: true, maxRetries: 1, retryDelay: 50 }).catch(() => {});
  }
});

t('自选保存位置不存在：明确报错，不静默换地方', async () => {
  assert.ok(sourceId, '前置用例未完成');
  const nope = path.join(os.tmpdir(), `tuku-conv-missing-${Date.now()}`);
  await assert.rejects(() => convertImage(sourceId, { to: 'tiff', mode: 'copy', outDir: nope }), /保存位置不可用/);
});

t('覆盖转换：换扩展名 / 删旧文件 / 留备份 / 同步 mime', async () => {
  const before = lib.getImage(sourceId);
  const oldPath = before.abs_path;
  const r = await convertImage(sourceId, { to: 'webp', mode: 'overwrite' });
  assert.equal(r.ok, true);
  assert.ok(r.backup && fs.existsSync(r.backup), '覆盖前应留下备份');

  const after = lib.getImage(sourceId);
  assert.match(after.abs_path, /\.webp$/);
  assert.equal(after.mime, 'image/webp');
  assert.equal(fs.existsSync(oldPath), false, '旧格式文件应被删除');
  assert.ok(fs.statSync(after.abs_path).size > 0);
});

t('已是目标格式：返回 skipped，不重复转', async () => {
  const r = await convertImage(sourceId, { to: 'webp', mode: 'copy' });
  assert.equal(r.skipped, true);
});

t('体积估算：无压缩格式按像素算，压缩格式不超过原始体积', () => {
  const info = { width: 1000, height: 1000, hasAlpha: false, depth: 8 };
  const rawBytes = 1000 * 1000 * 3;
  assert.ok(estimateOutputBytes(info, getFormat('bmp'), 100_000) >= rawBytes);
  assert.ok(estimateOutputBytes(info, getFormat('png'), 100_000) <= rawBytes);
});

/**
 * 打包实测：release-build 产物存在时，用打包内的 magick.exe 真正转一次。
 * 走子进程是因为要伪造 process.resourcesPath（Electron 打包后才有的属性），
 * 在当前进程里改它会污染其它用例。
 */
const PACK_RES = path.resolve('release-build/win-unpacked/resources');
const packExe = path.join(PACK_RES, 'imagemagick', 'magick.exe');
const p = fs.existsSync(packExe) ? test : test.skip;

p('打包产物：resourcesPath 探测命中 extraResources 里的 magick，并完成一次真实转换', async () => {
  const script = `
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    Object.defineProperty(process, 'resourcesPath', { value: ${JSON.stringify(PACK_RES)}, configurable: true });
    delete process.env.TUKU_MAGICK;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-pack-'));
    try {
      const im = await import(${JSON.stringify(pathToFileURL(path.resolve('server/lib/imagemagick.js')).href)});
      const st = await im.detect({ refresh: true });
      const sharp = (await import('sharp')).default;
      const src = path.join(tmp, 'in.png');
      const out = path.join(tmp, 'out.bmp');
      await sharp({ create: { width: 64, height: 48, channels: 4, background: { r: 10, g: 200, b: 30, alpha: 0.5 } } }).png().toFile(src);
      await im.convert(src, 'BMP:' + out, [], { timeoutMs: 30000 });
      const info = await im.identify(out);
      console.log(JSON.stringify({ st, info, bytes: fs.statSync(out).size }));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
    }
  `;
  const { stdout } = await new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', script], { cwd: path.resolve('.') }, (err, so, se) =>
      err ? reject(new Error(`${err.message}\n${se}`)) : resolve({ stdout: so })
    );
  });
  const r = JSON.parse(stdout.trim().split(/\r?\n/).pop());
  assert.equal(r.st.available, true);
  assert.match(r.st.bin.replace(/\\/g, '/'), /release-build\/win-unpacked\/resources\/imagemagick\/magick\.exe$/);
  assert.equal(r.st.hdri, true, '打包的应是 Q16-HDRI 版本');
  assert.equal(r.info.format, 'bmp');
  assert.equal(r.info.width, 64);
  assert.ok(r.bytes > 0);
});

test.after(async () => {
  // 先关库：Windows 上文件被 SQLite 句柄占着时，递归删除会重试到超时（实测 13 秒）
  try {
    db.close();
  } catch {
    /* 已关闭 */
  }
  // 写回会触发以图搜图/实例特征的 reembed，它们常驻一个 Worker；
  // 不主动收掉的话 node --test 会等 Worker 空闲退出，整个文件白等二十多秒
  try {
    const instance = await import('../server/lib/instance-embed.js');
    instance.resetInstanceCache();
  } catch {
    /* 模块不可用就算了 */
  }
  try {
    const clip = await import('../server/clip.js');
    clip.resetVecCache();
  } catch {
    /* 模块不可用就算了 */
  }
  // Windows 上 SQLite 句柄可能还占着目录，清不掉就留给系统临时目录（不再重试，避免卡十几秒）
  await fsp.rm(USER_ROOT, { recursive: true, force: true, maxRetries: 1, retryDelay: 50 }).catch(() => {});
});
