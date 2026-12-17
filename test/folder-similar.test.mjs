import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 相似文件夹智能合并（#4）核心不变量：
// 1) 结论只是「建议」：检测不写库，合并必须显式调 mergeFolders。
// 2) 内容相同（pHash 一致）的两个夹被识别为相似；不同内容的不会被误报。
// 3) 合并把源夹及其子夹的图片关联并进目标夹，源夹删除，图片本身一张不删。
// 4) 隐私空间（加锁）的夹不参与建议；父夹不能被并进自己的子夹。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-fsimilar-'));
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_DATA_DIR = path.join(tmp, 'data');
process.env.TUKU_DEFAULT_STORAGE_DIR = path.join(tmp, 'storage');
process.env.TUKU_THUMB_WIDTH = '320';

const { db } = await import('../server/db.js');
const { createVirtualFolder, addImagesToFolder, mergeFolders, deleteFolder } = await import('../server/folders.js');
const { findSimilarFolders, normalizeFolderName } = await import('../server/lib/folder-similar.js');

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows：sqlite 句柄未释放时删不掉 */
  }
});

const now = new Date().toISOString();
const insImg = db.prepare(
  "INSERT INTO images(title, abs_path, phash, created_at) VALUES (?, ?, ?, ?)"
);
function addImg(name, phash) {
  return Number(insImg.run(name, path.join(tmp, name), phash, now).lastInsertRowid);
}

const H = [
  'ffffffffffffffff',
  'fffffffffffffffe',
  '0f0f0f0f0f0f0f0f',
  'aaaaaaaaaaaaaaaa',
  '5555555555555555',
];
const ids = H.map((h, i) => addImg(`a${i}.jpg`, h));

const trip = createVirtualFolder('2023 旅行', null);
const tripCopy = createVirtualFolder('2023 旅行 (1)', null);
const other = createVirtualFolder('产品图', null);

addImagesToFolder(trip, ids.slice(0, 3));
addImagesToFolder(tripCopy, ids.slice(0, 3));
addImagesToFolder(other, ids.slice(3, 5));

test('文件夹名归一化：去括号序号、副本与空白', () => {
  assert.equal(normalizeFolderName('2023 旅行 (1)'), normalizeFolderName('2023 旅行'));
  assert.equal(normalizeFolderName('婚礼-副本'), normalizeFolderName('婚礼'));
});

test('建议候选：内容相同的两个夹被识别，不同内容的不误报，且检测不写库', () => {
  const before = db.prepare('SELECT COUNT(*) AS c FROM folders').get().c;
  const cs = findSimilarFolders();
  const pair = cs.find((c) => (c.aId === trip && c.bId === tripCopy) || (c.aId === tripCopy && c.bId === trip));
  assert.ok(pair, JSON.stringify(cs));
  assert.equal(pair.ratio, 1);
  assert.ok(pair.score >= 0.9, `score=${pair.score}`);
  assert.equal(pair.reason, 'phash');
  assert.equal(pair.aCount, 3);
  assert.equal(cs.some((c) => c.aId === other || c.bId === other), false, '不同内容的夹不应入选');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM folders').get().c, before, '检测不该改动任何行');
});

test('合并：源夹图片关联并进目标夹，源夹删除，图片本身不动', () => {
  const target = trip;
  const source = tripCopy;
  const r = mergeFolders(target, [source]);
  assert.equal(r.ok, true);
  assert.equal(r.targetId, target);
  assert.deepEqual(r.removed, [source]);
  assert.equal(r.movedFolders, 1);
  assert.equal(db.prepare('SELECT id FROM folders WHERE id = ?').get(source), undefined, '源夹应被删除');
  assert.ok(db.prepare('SELECT id FROM folders WHERE id = ?').get(target), '目标夹应保留');
  const inTarget = db.prepare('SELECT image_id FROM image_folders WHERE folder_id = ?').all(target).map((x) => x.image_id).sort();
  assert.deepEqual(inTarget, ids.slice(0, 3).sort((a, b) => a - b));
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM images').get().c, H.length, '一张图都不能删');
  // 合并后不再出现该对建议
  const cs = findSimilarFolders();
  assert.equal(cs.some((c) => c.aId === source || c.bId === source), false);
});

test('隐私空间（加锁）的夹不参与建议', () => {
  const p1 = createVirtualFolder('私密', null);
  const p2 = createVirtualFolder('私密 2', null);
  addImagesToFolder(p1, ids.slice(0, 3));
  addImagesToFolder(p2, ids.slice(0, 3));
  db.prepare('UPDATE folders SET lock_hash = ? WHERE id = ?').run('deadbeef', p2);
  const cs = findSimilarFolders();
  assert.equal(cs.some((c) => c.aId === p2 || c.bId === p2), false);
  deleteFolder(p1);
  db.prepare('UPDATE folders SET lock_hash = ? WHERE id = ?').run('', p2);
  deleteFolder(p2);
});

test('守卫：不能把父文件夹合并进自己的子文件夹', () => {
  const parent = createVirtualFolder('父夹', null);
  const child = createVirtualFolder('子夹', parent);
  assert.throws(() => mergeFolders(child, [parent]), /不能把父文件夹合并进它的子文件夹/);
  deleteFolder(parent);
});