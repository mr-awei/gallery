import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeResults } from '../server/sanitize.js';

test('空输入立即返回空数组', () => {
  assert.deepEqual(sanitizeResults([]), []);
  assert.deepEqual(sanitizeResults(null), []);
});

test('过滤非 http(s)、超长 URL', () => {
  const long = `https://a.com/${'x'.repeat(2100)}`;
  const out = sanitizeResults([
    { url: 'javascript:alert(1)' },
    { url: 'ftp://a.com/x.jpg' },
    { url: '' },
    { url: long },
    { url: 'https://ok.com/1.jpg', title: 'ok' },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].url, 'https://ok.com/1.jpg');
  assert.equal(out[0].title, 'ok');
});

test('按 URL 去重且保留首次出现的附加字段', () => {
  const out = sanitizeResults([
    { url: 'https://a.com/1.jpg', title: 'first' },
    { url: 'https://a.com/1.jpg', title: 'second' },
    { url: 'HTTP://A.COM/2.jpg' },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].title, 'first');
  // 大小写不同按不同 URL 处理（服务端不做规范化，避免误合并）
  assert.equal(out[1].url, 'HTTP://A.COM/2.jpg');
});

test('limit 封顶且按顺序截断', () => {
  const list = Array.from({ length: 10 }, (_, i) => ({ url: `https://a.com/${i}.jpg` }));
  const out = sanitizeResults(list, { limit: 3 });
  assert.equal(out.length, 3);
  assert.deepEqual(out.map((x) => x.url), [
    'https://a.com/0.jpg',
    'https://a.com/1.jpg',
    'https://a.com/2.jpg',
  ]);
});

test('默认 limit 为 240', () => {
  const list = Array.from({ length: 300 }, (_, i) => ({ url: `https://a.com/${i}.jpg` }));
  assert.equal(sanitizeResults(list).length, 240);
});

test('alts（备用地址）放行合法数组，拒绝脏数据', () => {
  const ok = sanitizeResults([
    { url: 'https://a.com/1.jpg', alts: ['https://img.bing.com/t/1.jpg', 'https://cdn.sogou.com/t/2.jpg'] },
  ]);
  assert.equal(ok.length, 1);
  assert.deepEqual(ok[0].alts, ['https://img.bing.com/t/1.jpg', 'https://cdn.sogou.com/t/2.jpg']);

  const bad = sanitizeResults([
    { url: 'https://a.com/2.jpg', alts: 'https://x.com/1.jpg' }, // 不是数组
    { url: 'https://a.com/3.jpg', alts: ['javascript:alert(1)'] }, // 非法协议
    { url: 'https://a.com/4.jpg', alts: [`https://x.com/${'y'.repeat(2100)}`] }, // 超长
    { url: 'https://a.com/5.jpg', alts: [1, 2] }, // 非字符串
    { url: 'https://a.com/6.jpg', alts: ['https://x.com/1.jpg', 'https://x.com/2.jpg', 'https://x.com/3.jpg', 'https://x.com/4.jpg', 'https://x.com/5.jpg'] }, // 超过 4 条
  ]);
  assert.equal(bad.length, 0);
  assert.equal(bad.rejected.length, 5);
});

test('pageUrl / needDetail：详情页线索必须是合法地址与布尔', () => {
  const ok = sanitizeResults([
    { url: 'https://a.com/1.jpg', pageUrl: 'https://news.example.com/p/1.html', needDetail: true },
    { url: 'https://a.com/2.jpg', pageUrl: '', needDetail: false },
    { url: 'https://a.com/3.jpg' },
  ]);
  assert.equal(ok.length, 3);
  assert.equal(ok[0].pageUrl, 'https://news.example.com/p/1.html');
  assert.equal(ok[0].needDetail, true);

  const bad = sanitizeResults([
    { url: 'https://a.com/4.jpg', pageUrl: 'javascript:alert(1)' },
    { url: 'https://a.com/5.jpg', pageUrl: 'file:///etc/passwd' },
    { url: 'https://a.com/6.jpg', needDetail: 'yes' },
  ]);
  assert.equal(bad.length, 0);
  assert.equal(bad.rejected.length, 3);
});

test('不改动原始数组与对象', () => {
  const item = { url: 'https://a.com/1.jpg' };
  const list = [item];
  const out = sanitizeResults(list);
  assert.equal(list.length, 1);
  assert.notEqual(out[0], item);
});
