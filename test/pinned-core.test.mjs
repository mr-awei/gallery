import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanPinned, mergePinned } from '../web/src/lib/pinned-core.ts';

/**
 * 工具栏配置的合并规则：升级后要么用服务端那份，要么迁移本地那份，
 * 绝不能因为「远端还没有」就把用户设置清空。
 */

test('cleanPinned：只保留字符串项，类型不对返回 null', () => {
  assert.deepEqual(cleanPinned(['a', 1, null, 'b']), ['a', 'b']);
  // 空数组是合法状态：用户把全部按钮塞回「更多」也是设置
  assert.deepEqual(cleanPinned([]), []);
  assert.equal(cleanPinned('a'), null);
  assert.equal(cleanPinned({ 0: 'a' }), null);
  assert.equal(cleanPinned(undefined), null);
});

test('mergePinned：服务端已有的项优先，本地只补缺失项', () => {
  const merged = mergePinned(
    { lightbox: ['ocr', 'download'] },
    { lightbox: ['anno', 'ocr'], bulk: ['delete'] }
  );
  assert.deepEqual(merged.lightbox, ['ocr', 'download']);
  assert.deepEqual(merged.bulk, ['delete']);
});

test('mergePinned：服务端为空时整体采用本地（升级迁移路径）', () => {
  assert.deepEqual(mergePinned(undefined, { lightbox: ['anno'] }), { lightbox: ['anno'] });
  assert.deepEqual(mergePinned({}, { bulk: [] }), { bulk: [] });
});

test('mergePinned：坏数据不污染结果，空数组不会被当成缺失', () => {
  const merged = mergePinned(
    { lightbox: [], junk: 'not-a-list' },
    { lightbox: ['anno'], junk: ['x'], bulk: ['delete'] }
  );
  // 服务端明确存了空数组：尊重「全部放回更多」，不被本地旧值覆盖
  assert.deepEqual(merged.lightbox, []);
  assert.deepEqual(merged.junk, ['x']);
  assert.deepEqual(merged.bulk, ['delete']);
});
