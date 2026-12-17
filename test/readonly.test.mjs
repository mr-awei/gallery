import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

// 只读挂载（外接硬盘 / SD 卡）核心不变量：
// 1) 路径按段判断：C:\card 下的 a.jpg 只读，C:\card2 不算。
// 2) 从库中移除只删记录，原文件留在卡上（不搬进回收站、不删除）。
// 3) 覆盖写原图（writeFileAtomic）被拒绝。
// 4) 默认严格只读，XMP 也不写；显式开启 readonlyXmpSidecar 后才允许 sidecar。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-readonly-'));
const storage = path.join(tmp, 'storage');
const card = path.join(tmp, 'card');
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_DATA_DIR = path.join(tmp, 'data');
process.env.TUKU_DEFAULT_STORAGE_DIR = storage;
process.env.TUKU_THUMB_WIDTH = '320';

const { importLocalImages } = await import('../server/importer.js');
const { isReadonlyPath, normalizeReadonlyDirs, READONLY_ERROR, xmpWriteBlockReason } = await import('../server/lib/readonly.js');
const { saveSettings } = await import('../server/db.js');
const { removeImage } = await import('../server/lib/trash.js');
const { writeFileAtomic } = await import('../server/library.js');
const { writeSidecar, readSidecar } = await import('../server/lib/xmp.js');
const { db } = await import('../server/db.js');

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows：sqlite 句柄未释放时删不掉 */
  }
});

fs.mkdirSync(card, { recursive: true });
const cardFile = path.join(card, 'IMG_0001.jpg');
await sharp({ create: { width: 320, height: 240, channels: 3, background: '#2255aa' } })
  .jpeg()
  .toFile(cardFile);

test('路径判定按路径段，C:\\card2 不会被 C:\\card 误命中', () => {
  saveSettings({ readonlyDirs: [card] });
  assert.equal(isReadonlyPath(cardFile), true);
  assert.equal(isReadonlyPath(card), true);
  assert.equal(isReadonlyPath(path.join(card, 'sub', 'x.jpg')), true);
  assert.equal(isReadonlyPath(card + '2' + path.sep + 'x.jpg'), false);
  assert.equal(isReadonlyPath(path.join(storage, 'x.jpg')), false);
  assert.deepEqual(normalizeReadonlyDirs([' ' + card + ' ', card]), [path.resolve(card)]);
});

let id;
test('只读目录的素材仍可扫描入库（能看能选片）', async () => {
  const r = await importLocalImages();
  assert.equal(r.errors, 0, JSON.stringify(r));
  const row = db.prepare('SELECT id, abs_path FROM images WHERE abs_path = ?').get(cardFile);
  assert.ok(row, '只读目录里的图应能被登记入库');
  id = row.id;
});

test('从库中移除只删记录，原文件留在只读目录', async () => {
  const r = await removeImage(id, { reason: '测试' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.readonly, true);
  assert.equal(fs.existsSync(cardFile), true, '只读原图不能被动');
  assert.equal(db.prepare('SELECT id FROM images WHERE id = ?').get(id), undefined);
  assert.equal(db.prepare('SELECT * FROM trash WHERE origin_path = ?').get(cardFile), undefined, '不应进回收站');
  // 重新登记，供后面写原图/写 XMP 用
  await importLocalImages();
  id = db.prepare('SELECT id FROM images WHERE abs_path = ?').get(cardFile).id;
});

test('覆盖写原图被拒绝', async () => {
  await assert.rejects(() => writeFileAtomic(cardFile, Buffer.from('xxx')), (err) => err.message === READONLY_ERROR);
});

test('默认严格只读：XMP 也被阻止；显式开启后才允许写 sidecar', () => {
  saveSettings({ readonlyDirs: [card], readonlyXmpSidecar: false });
  assert.ok(xmpWriteBlockReason(cardFile));
  assert.equal(fs.existsSync(path.join(card, 'IMG_0001.xmp')), false, '默认不能在卡上生成 XMP');

  saveSettings({ readonlyXmpSidecar: true });
  assert.equal(xmpWriteBlockReason(cardFile), '');
  const w = writeSidecar(cardFile, { rating: 4, label: 'green', tags: ['精选'] });
  assert.equal(w.ok, true, w.error);
  const back = readSidecar(cardFile);
  assert.equal(back.rating, 4);
  assert.deepEqual(back.tags, ['精选']);
});