import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

// EXIF 时区批量修正核心不变量：
// 1) 原字节平移：DateTimeOriginal / DateTime / DateTimeDigitized 一起改，带跨日/跨月正确进位。
// 2) 像素数据一字节不动（只改 EXIF 段里的日期 ASCII）。
// 3) 没有 EXIF 时间的 JPEG → changed=0；非 JPEG 明确识别为非 JPEG。
import { isJpegFile, patchExifTimeBuffer } from '../server/lib/exif-tz.js';
import { parseExif } from '../server/lib/exif.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-exiftz-'));

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

async function makeJpegWithExif(file, dt) {
  await sharp({ create: { width: 64, height: 48, channels: 3, background: '#3366ff' } })
    .jpeg()
    .withExif({
      IFD0: { DateTime: dt },
      IFD2: { DateTimeOriginal: dt, DateTimeDigitized: dt },
    })
    .toFile(file);
}

async function readRawExif(file) {
  const meta = await sharp(file).metadata();
  return meta.exif || Buffer.alloc(0);
}

test('平移 +8 小时：三个日期标签都改，跨日进位正确，像素不变', async () => {
  const file = path.join(tmp, 'a.jpg');
  await makeJpegWithExif(file, '2026:03:01 20:30:00');
  const before = fs.readFileSync(file);
  const beforePixels = before.subarray(before.indexOf(Buffer.from([0xff, 0xda]))); // SOS 之后全是压缩数据

  const r = patchExifTimeBuffer(before, 8 * 60);
  assert.equal(r.changed, 3, JSON.stringify(r));
  assert.deepEqual(r.dates.sort(), ['2026:03:02 04:30:00', '2026:03:02 04:30:00', '2026:03:02 04:30:00']);
  fs.writeFileSync(file, before);

  const parsed = parseExif(await readRawExif(file));
  assert.equal(parsed.takenAt, '2026:03:02 04:30:00');

  // 压缩数据段（SOS 之后）逐字节一致
  const after = fs.readFileSync(file);
  const afterPixels = after.subarray(after.indexOf(Buffer.from([0xff, 0xda])));
  assert.ok(afterPixels.equals(beforePixels), '像素/压缩数据不能被改动');
});

test('负向平移跨月：2026-03-01 02:00 − 5h → 2026-02-28 21:00', async () => {
  const file = path.join(tmp, 'b.jpg');
  await makeJpegWithExif(file, '2026:03:01 02:00:00');
  const buf = fs.readFileSync(file);
  const r = patchExifTimeBuffer(buf, -5 * 60);
  assert.equal(r.changed, 3);
  assert.ok(r.dates.every((d) => d === '2026:02:28 21:00:00'), JSON.stringify(r.dates));
});

test('无 EXIF 时间的 JPEG → changed=0（不假装成功）；非 JPEG 识别为 false', async () => {
  const plain = path.join(tmp, 'plain.jpg');
  await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ff0000' } })
    .jpeg()
    .toFile(plain);
  const r = patchExifTimeBuffer(fs.readFileSync(plain), 60);
  assert.equal(r.changed, 0);

  const png = path.join(tmp, 'x.png');
  await sharp({ create: { width: 16, height: 16, channels: 3, background: '#00ff00' } })
    .png()
    .toFile(png);
  assert.equal(isJpegFile(png), false);
  assert.equal(isJpegFile(plain), true);
});