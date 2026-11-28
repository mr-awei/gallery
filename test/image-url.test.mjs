import test from 'node:test';
import assert from 'node:assert/strict';
import { clearerVariants, looksLikeThumb } from '../server/lib/image-url.js';

test('搜狐 CDN 的 q_/w_ 尺寸段能剥掉，拿到原图路径', () => {
  const small = 'http://5b0988e595225.cdn.sohucs.com/q_70,c_zoom,w_640/images/20181223/1c8af5e2.jpeg';
  const [big] = clearerVariants(small);
  assert.equal(big, 'http://5b0988e595225.cdn.sohucs.com/images/20181223/1c8af5e2.jpeg');
});

test('微博图床的 orj1080 / mw690 / thumb150 换到 large', () => {
  assert.deepEqual(clearerVariants('https://wx1.sinaimg.cn/orj1080/006abc.jpg'), [
    'https://wx1.sinaimg.cn/large/006abc.jpg',
  ]);
  assert.deepEqual(clearerVariants('https://wx1.sinaimg.cn/mw690/006abc.jpg'), [
    'https://wx1.sinaimg.cn/large/006abc.jpg',
  ]);
  assert.deepEqual(clearerVariants('https://wx1.sinaimg.cn/thumb150/006abc.jpg'), [
    'https://wx1.sinaimg.cn/large/006abc.jpg',
  ]);
});

test('花瓣 _fw 尺寸后缀去掉', () => {
  assert.deepEqual(clearerVariants('https://hbimg.huaban.com/abc123_fw658'), ['https://hbimg.huaban.com/abc123']);
});

test('文件名里的 -300x200 / _640x480 去掉，但大尺寸与日期不动', () => {
  assert.deepEqual(clearerVariants('https://a.com/p/photo-300x200.jpg'), ['https://a.com/p/photo.jpg']);
  assert.deepEqual(clearerVariants('https://a.com/p/photo_640x480.jpg'), ['https://a.com/p/photo.jpg']);
  // 真·大图尺寸后缀不是缩略图，改了会 404
  assert.deepEqual(clearerVariants('https://a.com/p/photo-1920x1080.jpg'), []);
  // 日期样式的数字不是尺寸
  assert.deepEqual(clearerVariants('https://a.com/p/IMG-2024x001.jpg'), []);
});

test('签名图床（抖音 ~tplv）一律不动', () => {
  const signed = 'https://p3-sign.toutiaoimg.com/x~tplv-obj:640:809.image?_iz=1&x-signature=abc';
  assert.deepEqual(clearerVariants(signed), []);
});

test('looksLikeThumb：自家缩略图 CDN、百度占位、小尺寸参数都算缩略图', () => {
  assert.equal(looksLikeThumb('https://p0.so.qhimg.com/t04523bfeabee193e65.jpg'), true);
  assert.equal(looksLikeThumb('https://img1.baidu.com/it/u=1,2&fm=253&fmt=auto'), true);
  assert.equal(looksLikeThumb('https://lizhicdn.search.qq.com/cdn/ybimages/9006/x.jpg'), true);
  assert.equal(looksLikeThumb('https://a.com/x.jpg?w=300'), true);
  assert.equal(looksLikeThumb('https://a.com/x.jpg?w=1920'), false, '大尺寸参数不算缩略图');
  assert.equal(looksLikeThumb('https://a.com/thumb/x.jpg'), true);
  assert.equal(looksLikeThumb('https://a.com/iconography.jpg'), false, '不该误伤普通文件名');
  assert.equal(looksLikeThumb('https://a.com/normal/photo.jpg'), false);
});

test('looksLikeThumb：已知尺寸低于门槛时算缩略图', () => {
  assert.equal(looksLikeThumb('https://a.com/x.jpg', { width: 300, height: 200, minLongSide: 800 }), true);
  assert.equal(looksLikeThumb('https://a.com/x.jpg', { width: 1600, height: 1200, minLongSide: 800 }), false);
});
