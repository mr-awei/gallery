import test from 'node:test';
import assert from 'node:assert/strict';
import { ENHANCE_STANDARDS, getStandardResolution } from '../server/lib/enhance-standards.js';

test('480P / 720P 已移除', () => {
  assert.equal(ENHANCE_STANDARDS['480p'], undefined);
  assert.equal(ENHANCE_STANDARDS['720p'], undefined);
});

test('档位覆盖 2K 到 8K+，每档都有 + 版本', () => {
  const expected = [
    '2k', '2k+', '3k', '3k+', '4k', '4k+', '5k', '5k+',
    '6k', '6k+', '7k', '7k+', '8k', '8k+',
  ];
  for (const k of expected) assert.ok(ENHANCE_STANDARDS[k], `缺少档位 ${k}`);
  assert.equal(Object.keys(ENHANCE_STANDARDS).length, expected.length + 1); // +custom
  assert.deepEqual(getStandardResolution('8k+'), { width: 8192, height: 4608 });
  assert.deepEqual(getStandardResolution('6k'), { width: 6144, height: 3456 });
});

test('历史低档位（480p/720p/1080p）统一回落到 2K', () => {
  for (const legacy of ['480p', '720p', '1080p']) {
    assert.deepEqual(getStandardResolution(legacy), { width: 2560, height: 1440 });
  }
});

test('未知档位回落到 2K', () => {
  assert.deepEqual(getStandardResolution('nope'), { width: 2560, height: 1440 });
});

test('自定义按宽高比收敛到 8K+', () => {
  assert.deepEqual(getStandardResolution('custom', { customWidth: 16000, customHeight: 9000 }), {
    width: 8192,
    height: 4608,
  });
  assert.deepEqual(getStandardResolution('custom', { customWidth: 3840, customHeight: 2160 }), {
    width: 3840,
    height: 2160,
  });
});
