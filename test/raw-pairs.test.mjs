import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

// RAW+JPEG 配对与跨格式保护的核心不变量：
// 1) 同目录同基名的 RAW 与 JPEG 被识别为一对；孤张 RAW / 孤张 JPEG 不配。
// 2) 自动配对只在预演确认后写库，JPEG 必须是组主（封面），RAW 仍在组里。
// 3) 相似清理遇到「还有 JPEG 配对的 RAW」必须跳过（protected），不进回收站。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-rawpair-'));
const storage = path.join(tmp, 'storage');
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_DATA_DIR = path.join(tmp, 'data');
process.env.TUKU_DEFAULT_STORAGE_DIR = storage;
process.env.TUKU_THUMB_WIDTH = '320';

const { importLocalImages } = await import('../server/importer.js');
const { findRawPairs, autoPairRaw, splitRawProtection } = await import('../server/lib/raw-pairs.js');
const { stackRows } = await import('../server/lib/stacks.js');
const { resolveSimilar } = await import('../server/lib/tidy.js');
const { db } = await import('../server/db.js');

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows：sqlite 句柄未释放时删不掉，留给系统临时目录 */
  }
});

const dir = path.join(storage, 'shoot');
fs.mkdirSync(dir, { recursive: true });
await sharp({ create: { width: 400, height: 300, channels: 3, background: '#3366ff' } })
  .jpeg()
  .toFile(path.join(dir, 'DSC0001.jpg'));
await sharp({ create: { width: 400, height: 300, channels: 3, background: '#cc4444' } })
  .jpeg()
  .toFile(path.join(dir, 'DSC0002.jpg'));
// 假 RAW：内容无所谓，导入只登记 + 尽量出预览，解不开不该影响入库
fs.writeFileSync(path.join(dir, 'DSC0001.arw'), Buffer.from('FAKE-RAW-1'));
fs.writeFileSync(path.join(dir, 'DSC0003.arw'), Buffer.from('FAKE-RAW-LONELY'));

let raw1;
let jpg1;
let jpg2;

test('导入：RAW 与 JPEG 都入库', async () => {
  const r = await importLocalImages({ dirs: [storage] });
  assert.equal(r.errors, 0, JSON.stringify(r));
  const rows = db.prepare('SELECT id, abs_path FROM images').all();
  assert.equal(rows.length, 4, JSON.stringify(rows));
  raw1 = rows.find((r) => r.abs_path.endsWith('DSC0001.arw')).id;
  jpg1 = rows.find((r) => r.abs_path.endsWith('DSC0001.jpg')).id;
  jpg2 = rows.find((r) => r.abs_path.endsWith('DSC0002.jpg')).id;
});

test('配对：只有同目录同基名的一对，孤张 RAW 不配', () => {
  const pairs = findRawPairs();
  assert.equal(pairs.length, 1, JSON.stringify(pairs));
  assert.equal(pairs[0].rawId, raw1);
  assert.equal(pairs[0].jpegId, jpg1);
  assert.equal(pairs[0].free, true);
});

test('预演不写库；确认后合成堆叠且 JPEG 为组主', () => {
  const dry = autoPairRaw({ apply: false });
  assert.equal(dry.candidates, 1);
  assert.equal(dry.applied, 0);
  assert.equal(db.prepare('SELECT stack_id FROM images WHERE id = ?').get(raw1).stack_id, 0);

  const r = autoPairRaw({ apply: true });
  assert.equal(r.applied, 1, JSON.stringify(r));
  const members = stackRows(jpg1);
  assert.equal(members.length, 2);
  assert.equal(db.prepare('SELECT stack_id FROM images WHERE id = ?').get(jpg1).stack_id, jpg1);
  assert.equal(db.prepare('SELECT stack_id FROM images WHERE id = ?').get(raw1).stack_id, jpg1);

  // 幂等：再跑一次没有新的可配对象
  assert.equal(autoPairRaw({ apply: false }).candidates, 0);
});

test('跨格式保护：带 JPEG 配对的 RAW 跳过删除，孤张 JPEG 可删', () => {
  const { removable, protected: kept } = splitRawProtection([raw1, jpg2]);
  assert.deepEqual(removable, [jpg2]);
  assert.deepEqual(kept.map((k) => k.id), [raw1]);
});

test('相似清理落地：RAW 原片被保护，removed=0 且 protected=1', async () => {
  const r = await resolveSimilar(jpg1, [raw1]);
  assert.equal(r.removed, 0);
  assert.equal(r.protected.length, 1);
  assert.equal(r.protected[0].id, raw1);
  assert.ok(db.prepare('SELECT id FROM images WHERE id = ?').get(raw1), 'RAW 仍在库中');
});
