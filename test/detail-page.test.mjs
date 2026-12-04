import test from 'node:test';
import assert from 'node:assert/strict';
import { pickBestImage } from '../server/lib/detail-page.js';

const PAGE = 'https://news.example.com/a/123.html';

test('og:image 优先于正文 <img>', () => {
  const html = `
    <html><head>
      <meta property="og:image" content="https://img.example.com/cover-1600x900.jpg" />
    </head><body>
      <img src="https://img.example.com/small.jpg" width="600" height="400" />
    </body></html>`;
  const best = pickBestImage(html, PAGE);
  assert.ok(best);
  assert.equal(best.url, 'https://img.example.com/cover-1600x900.jpg');
  assert.equal(best.why, 'og:image');
});

test('没有 og:image 时按 srcset 最大宽度取', () => {
  const html = `<img srcset="https://img.example.com/a-300.jpg 300w, https://img.example.com/a-1200.jpg 1200w, https://img.example.com/a-800.jpg 800w" src="https://img.example.com/a-300.jpg">`;
  const best = pickBestImage(html, PAGE);
  assert.ok(best);
  assert.equal(best.url, 'https://img.example.com/a-1200.jpg');
});

test('相对路径按详情页地址补全', () => {
  const html = `<meta property="og:image" content="/uploads/2026/photo.jpg" />`;
  const best = pickBestImage(html, PAGE);
  assert.equal(best?.url, 'https://news.example.com/uploads/2026/photo.jpg');
});

test('logo / icon / 静态资源目录不会被当成正文图', () => {
  const html = `
    <img src="https://news.example.com/static/logo.png" width="1200" height="1200">
    <img src="https://news.example.com/images/avatar/1.jpg" width="800" height="800">
  `;
  assert.equal(pickBestImage(html, PAGE), null);
});

test('data: 与 svg 直接跳过', () => {
  const html = `
    <meta property="og:image" content="data:image/png;base64,AAAA">
    <img src="https://news.example.com/logo.svg">
  `;
  assert.equal(pickBestImage(html, PAGE), null);
});

test('JSON-LD 的 image 可用', () => {
  const html = `<script type="application/ld+json">{"@type":"NewsArticle","image":["https://img.example.com/l1.jpg","https://img.example.com/l2.jpg"]}</script>`;
  const best = pickBestImage(html, PAGE);
  assert.ok(best);
  assert.equal(best.why, 'JSON-LD image');
  assert.match(best.url, /^https:\/\/img\.example\.com\/l\d\.jpg$/);
});

test('空页面返回 null，不抛错', () => {
  assert.equal(pickBestImage('', PAGE), null);
  assert.equal(pickBestImage('<html><body>没有图</body></html>', PAGE), null);
  assert.equal(pickBestImage(null, PAGE), null);
});

test('画廊页「点开看原图」：a[href] 的大图胜过小缩略图', () => {
  const html = `
    <a href="https://img.example.com/photo-4000x3000.jpg">
      <img src="https://img.example.com/photo-320x240.jpg" width="320" height="240">
    </a>`;
  const best = pickBestImage(html, PAGE);
  assert.ok(best);
  assert.equal(best.url, 'https://img.example.com/photo-4000x3000.jpg');
  assert.equal(best.why, 'a[href]');
});

test('尺寸线索比可信度优先：小 og:image 让位给页面里的大图', () => {
  const html = `
    <meta property="og:image" content="https://img.example.com/cover-320x180.jpg" />
    <a href="https://img.example.com/full-4000.jpg"><img src="/thumb.jpg"></a>`;
  const best = pickBestImage(html, PAGE);
  assert.equal(best?.url, 'https://img.example.com/full-4000.jpg');
});

test('普通 <img src> 没有尺寸属性也能返回（以前恒被 MIN_SCORE 挡住）', () => {
  const best = pickBestImage('<img src="https://img.example.com/big.jpg">', PAGE);
  assert.ok(best);
  assert.equal(best.url, 'https://img.example.com/big.jpg');
});

test('已知长边不足 100 的图标直接出局', () => {
  const html = `<img src="https://img.example.com/track.gif" width="1" height="1">`;
  assert.equal(pickBestImage(html, PAGE), null);
});

test('srcset 的 w 描述符用于估算尺寸', () => {
  const html = `<img srcset="https://img.example.com/x-800.jpg 800w, https://img.example.com/x-2400.jpg 2400w">`;
  const best = pickBestImage(html, PAGE);
  assert.equal(best?.url, 'https://img.example.com/x-2400.jpg');
  assert.ok((best?.estimatedLong || 0) >= 2400);
});
