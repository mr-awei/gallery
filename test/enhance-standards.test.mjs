import test from 'node:test';
import assert from 'node:assert/strict';
import { ENHANCE_STANDARDS, getStandardResolution } from '../server/lib/enhance-standards.js';
import {
  orientTarget,
  getStandardTarget,
  standardScale,
  meetsStandard,
} from '../server/lib/enhance-standards.js';
import { formatFitError, resolveOutputFormat } from '../server/lib/detail-finish.js';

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

test('档位按图片方向旋转：竖图的 2K 是 1440×2560', () => {
  // 竖图：长边对长边、短边对短边
  assert.deepEqual(orientTarget({ width: 2560, height: 1440 }, 1000, 1778), {
    width: 1440,
    height: 2560,
  });
  // 横图保持原样
  assert.deepEqual(orientTarget({ width: 2560, height: 1440 }, 1778, 1000), {
    width: 2560,
    height: 1440,
  });
  // 方图不旋转（按长边判定）
  assert.deepEqual(orientTarget({ width: 2560, height: 1440 }, 1000, 1000), {
    width: 2560,
    height: 1440,
  });
  assert.deepEqual(getStandardTarget('2k', {}, 1080, 1920), { width: 1440, height: 2560 });
  assert.deepEqual(getStandardTarget('2k', {}, 1920, 1080), { width: 2560, height: 1440 });
});

test('竖图不再被「高已超过横屏档位」误判为达标', () => {
  // 旧的竖图算法：max(2560/1000, 1440/1778) 会放大成 2560×4552（11.6MP）
  assert.equal(meetsStandard('2k', {}, 1000, 1778), false);
  assert.equal(standardScale(getStandardTarget('2k', {}, 1000, 1778), 1000, 1778).toFixed(2), '1.44');
  assert.equal(Math.round(1778 * 1.44), 2560);
  // 竖图刚好 2K
  assert.equal(meetsStandard('2k', {}, 1440, 2560), true);
  // 横图规则不变
  assert.equal(meetsStandard('2k', {}, 1920, 1080), false);
  assert.equal(meetsStandard('2k', {}, 2560, 1440), true);
  // 竖图 5000×9000（长边 9000 > 8192）已超过 8K+，不该再被推荐增强
  assert.equal(meetsStandard('8k+', {}, 5000, 9000), true);
});

test('WebP 单边 16383px 上限：提前报可读错误，放得下不拦', () => {
  // 1456×3151 的竖图选 8K：按宽度放大后长边会到 16621，超出 libwebp 上限
  assert.match(formatFitError('webp', 7680, 16621), /超出 WEBP 单边 16383px/);
  assert.match(formatFitError('webp', 7680, 16621), /转成 JPEG/);
  assert.equal(formatFitError('webp', 7680, 16383), '');
  assert.equal(formatFitError('jpeg', 7680, 16621), '');
});

test('装不下 WebP 时：未确认带 code 拒绝，确认后改存 JPEG', () => {
  assert.throws(
    () => resolveOutputFormat('webp', 7680, 16621, false),
    (err) => err.code === 'format_convert_needed' && /WEBP/.test(err.message)
  );
  assert.equal(resolveOutputFormat('webp', 7680, 16621, true), 'jpeg');
  // 放得下就保持原格式，不要无缘无故改扩展名
  assert.equal(resolveOutputFormat('webp', 7680, 8000, true), 'webp');
  assert.equal(resolveOutputFormat('jpeg', 7680, 16621, false), 'jpeg');
});
