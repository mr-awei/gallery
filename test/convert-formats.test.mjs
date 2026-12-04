import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONVERT_FORMATS,
  getFormat,
  normalizeSourceKey,
  normalizeMagickFormat,
  buildEncodeArgs,
  formatWarnings,
} from '../server/lib/convert-formats.js';

test('格式目录：key / 扩展名 / MIME 都唯一，分组合法', () => {
  const keys = new Set();
  const exts = new Set();
  const mimes = new Set();
  const groups = new Set(['lossless', 'near', 'limited', 'lossy']);
  for (const f of CONVERT_FORMATS) {
    assert.ok(!keys.has(f.key), `key 重复：${f.key}`);
    assert.ok(!exts.has(f.ext), `扩展名重复：${f.ext}`);
    assert.ok(!mimes.has(f.mime), `MIME 重复：${f.mime}`);
    assert.ok(groups.has(f.group), `分组非法：${f.group}`);
    assert.ok(f.label && f.note, `${f.key} 缺展示字段`);
    assert.ok(f.maxDepth >= 1, `${f.key} 位深缺失`);
    keys.add(f.key);
    exts.add(f.ext);
    mimes.add(f.mime);
  }
  // 首批承诺「几十种」
  assert.ok(CONVERT_FORMATS.length >= 20, `格式太少：${CONVERT_FORMATS.length}`);
});

test('逐像素无损组必须声明能力，受限组必须写清限制', () => {
  for (const f of CONVERT_FORMATS) {
    if (f.group === 'lossless') {
      assert.equal(typeof f.alpha, 'boolean', `${f.key} 缺 alpha`);
      assert.equal(f.limitation, undefined, `${f.key} 是无损却带了限制标记`);
    }
    if (f.group === 'near' || f.group === 'limited' || f.group === 'lossy') {
      assert.ok(f.limitation, `${f.key} 属 ${f.group} 却没有 limitation`);
    }
    if (f.group === 'limited' && f.limitation === 'max256') assert.equal(f.maxSide, 256);
  }
});

test('源格式归一：mime 与扩展名都收敛到目录 key', () => {
  assert.equal(normalizeSourceKey({ mime: 'image/jpeg', abs_path: 'a.jpg' }), 'jpeg');
  assert.equal(normalizeSourceKey({ mime: 'image/tiff', abs_path: 'a.tif' }), 'tiff');
  assert.equal(normalizeSourceKey({ mime: 'image/x-tga', abs_path: 'a.tga' }), 'tga');
  assert.equal(normalizeSourceKey({ mime: '', abs_path: 'A.JPEG' }), 'jpeg');
  assert.equal(normalizeSourceKey({ mime: '', abs_path: 'A.JFIF' }), 'jpeg');
  assert.equal(normalizeSourceKey({ mime: 'image/vnd.adobe.photoshop', abs_path: 'a.psd' }), 'psd');
  assert.equal(normalizeMagickFormat('PPM'), 'ppm');
  assert.equal(normalizeMagickFormat('JP2'), 'jp2');
  assert.equal(normalizeMagickFormat('JPG'), 'jpeg');
});

test('预检提示：透明/位深/多帧/受限都要点名', () => {
  const bmp = getFormat('bmp');
  const info = { width: 4000, height: 3000, depth: 16, frames: 3, hasAlpha: true, colorspace: 'sRGB' };
  const codes = formatWarnings(info, bmp).map((w) => w.code);
  assert.ok(codes.includes('animation'), '多帧没提示');
  assert.ok(codes.includes('alpha'), '丢透明没提示');
  assert.ok(codes.includes('depth'), '降位深没提示');

  // 无损且能力够：不应有任何警告
  const png = getFormat('png');
  assert.deepEqual(
    formatWarnings({ width: 100, height: 100, depth: 8, frames: 1, hasAlpha: true, colorspace: 'sRGB' }, png),
    []
  );

  // 图标超尺寸
  const ico = getFormat('ico');
  const w = formatWarnings({ width: 1024, height: 1024, depth: 8, frames: 1, hasAlpha: false }, ico);
  assert.ok(w.some((x) => x.code === 'resize'));
});

test('编码参数：无损压缩 / 不压缩 / 透明压平 / 色彩空间', () => {
  const png = getFormat('png');
  const base = { info: { depth: 8, colorspace: 'sRGB', hasAlpha: false }, noCompression: false };
  assert.ok(buildEncodeArgs(png, base).includes('png:compression-level=9'));
  assert.ok(buildEncodeArgs(png, { ...base, noCompression: true }).includes('png:compression-level=0'));

  const tiff = getFormat('tiff');
  const tiffArgs = buildEncodeArgs(tiff, { ...base, info: { ...base.info, depth: 16 } });
  assert.ok(tiffArgs.includes('zip') && tiffArgs.includes('-depth') && tiffArgs.includes('16'));

  const webp = getFormat('webp');
  assert.ok(buildEncodeArgs(webp, base).includes('webp:lossless=true'));

  // 目标不支持透明：必须 flatten，且用用户背景色
  const jpeg = getFormat('jpeg');
  const jargs = buildEncodeArgs(jpeg, { ...base, info: { ...base.info, hasAlpha: true }, background: '#000000' });
  assert.ok(jargs.includes('#000000') && jargs.includes('-alpha'));

  // CMYK 源要先转 sRGB
  const cmyk = buildEncodeArgs(png, { ...base, info: { ...base.info, colorspace: 'CMYK' } });
  assert.ok(cmyk.includes('-colorspace') && cmyk.includes('sRGB'));

  // 16 位源转 PNG 要显式保留 16 位
  const deep = buildEncodeArgs(png, { ...base, info: { ...base.info, depth: 16 } });
  assert.ok(deep.includes('-depth') && deep.includes('16'));
});
