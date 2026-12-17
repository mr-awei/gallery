import test from 'node:test';
import assert from 'node:assert/strict';
import {
  upscaleDoubanUrl,
  parseCommonsSearch,
  extractDoubanImages,
  parseDoubanApiSearch,
  extractTiebaThreads,
  extractTiebaImages,
} from '../server/lib/site-parsers.js';

test('Wikimedia Commons：formatversion=2 数组与旧版对象都能解析', () => {
  const v2 = {
    query: {
      pages: [
        { title: 'File:A.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/a.jpg', width: 4000, height: 3000 }] },
        { title: 'File:B.png', imageinfo: [{ url: 'https://upload.wikimedia.org/b.png', width: 100, height: 80 }] },
        { title: 'File:Bad.jpg', imageinfo: [] },
      ],
    },
  };
  assert.deepEqual(parseCommonsSearch(v2).map((x) => x.url), [
    'https://upload.wikimedia.org/a.jpg',
    'https://upload.wikimedia.org/b.png',
  ]);
  assert.deepEqual(parseCommonsSearch(v2, { minLongSide: 800 }).map((x) => x.url), [
    'https://upload.wikimedia.org/a.jpg',
  ]);
  const legacy = { query: { pages: { '12': { imageinfo: [{ url: 'https://upload.wikimedia.org/c.jpg', width: 900, height: 900 }] } } } };
  assert.equal(parseCommonsSearch(legacy)[0].url, 'https://upload.wikimedia.org/c.jpg');
  assert.deepEqual(parseCommonsSearch({ error: { info: 'bad' } }), []);
  assert.deepEqual(parseCommonsSearch({ query: { pages: [{ imageinfo: [{ url: 'javascript:alert(1)' }] }] } }), []);
});

test('Wikimedia Commons：大图优先用缩略地址，未缩放/超限时回退原图或跳过', () => {
  const big = {
    query: {
      pages: [
        {
          title: 'File:Big.jpg',
          imageinfo: [
            {
              url: 'https://upload.wikimedia.org/a.jpg',
              thumburl: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/a/aa/A.jpg/1920px-A.jpg',
              width: 4000,
              height: 3000,
              size: 9 * 1024 * 1024,
            },
          ],
        },
      ],
    },
  };
  assert.equal(
    parseCommonsSearch(big)[0].url,
    'https://thumb.wikimedia.org/wikipedia/commons/thumb/a/aa/A.jpg/1920px-A.jpg'
  );

  // 小图拿到的 thumburl 带 thumbnail_unscaled，不是 /thumb/ 路径：仍用原图
  const unscaled = {
    query: {
      pages: [
        {
          imageinfo: [
            {
              url: 'https://upload.wikimedia.org/small.jpg',
              thumburl: 'https://upload.wikimedia.org/small.jpg?utm_campaign=thumbnail_unscaled',
              width: 900,
              height: 600,
              size: 1024,
            },
          ],
        },
      ],
    },
  };
  assert.equal(parseCommonsSearch(unscaled)[0].url, 'https://upload.wikimedia.org/small.jpg');

  // 没有可用缩略图、原图又超过单张大小上限：提前跳过，不占下载队列
  const oversized = {
    query: {
      pages: [{ imageinfo: [{ url: 'https://upload.wikimedia.org/huge.jpg', width: 4000, height: 3000, size: 9 * 1024 * 1024 }] }],
    },
  };
  assert.deepEqual(parseCommonsSearch(oversized, { maxBytes: 5 * 1024 * 1024 }), []);
  assert.equal(parseCommonsSearch(oversized, { maxBytes: 10 * 1024 * 1024 }).length, 1);
});

test('豆瓣移动端 rexxar 搜索：优先原图、转 https、去重并跳过 avatar', () => {
  const json = {
    contents: {
      items: [
        {
          target: {
            card_subtitle: '壁纸小组',
            photos: [
              { raw: { url: 'http://nenya.doubanio.com/view/group_topic/raw/p1.jpg', width: 1200, height: 800 }, large: { url: 'https://nenya.doubanio.com/view/group_topic/l/public/p1.jpg' } },
              { large: { url: 'https://nenya3.doubanio.com/view/group_topic/l/public/p2.jpg', width: 500, height: 900 } },
              { large: { url: 'https://nenya3.doubanio.com/view/group_topic/l/public/p2.jpg' } },
              { large: { url: 'https://img9.doubanio.com/view/group/sqxs/public/avatar.jpg' } },
            ],
          },
        },
      ],
    },
  };
  const out = parseDoubanApiSearch(json);
  assert.deepEqual(out.map((x) => x.url), [
    'https://nenya.doubanio.com/view/group_topic/raw/p1.jpg',
    'https://nenya3.doubanio.com/view/group_topic/l/public/p2.jpg',
  ]);
  assert.equal(out[0].width, 1200);
  assert.equal(parseDoubanApiSearch({}).length, 0);
});

test('豆瓣：放大缩略图、去重、排除头像图标', () => {
  assert.equal(
    upscaleDoubanUrl('https://img9.doubanio.com/view/photo/s_ratio_poster/public/p123.jpg'),
    'https://img9.doubanio.com/view/photo/l_ratio_poster/public/p123.jpg'
  );
  const html = `
    <img src="https:\\/\\/img9.doubanio.com\\/view\\/photo\\/s_ratio_poster\\/public\\/p123.jpg">
    <img data-src="https://img2.doubanio.com/view/photo/m_ratio_poster/public/p456.webp?x=1">
    <img src="https://img1.doubanio.com/favicon/avatar/u1.jpg">
    <img src="https://img9.doubanio.com/view/photo/s_ratio_poster/public/p123.jpg">
  `;
  const out = extractDoubanImages(html);
  assert.ok(out.includes('https://img9.doubanio.com/view/photo/l_ratio_poster/public/p123.jpg'));
  assert.ok(out.some((u) => u.includes('p456.webp')));
  assert.equal(out.length, 2, '重复与头像都要被排掉');
});

test('贴吧：帖子 id 与图片 URL 提取', () => {
  const list = `<a href="/p/8123456789">A</a><a href="/p/8123456789">A</a><span>"tid": "7987654321"</span>`;
  assert.deepEqual(extractTiebaThreads(list), ['8123456789', '7987654321']);
  const post = `
    <img bpic="//imgsrc.baidu.com/forum/w%3D580/sign=abc/aaa.jpg">
    <img src="https://tiebapic.baidu.com/forum/pic/item/bbb.png">
    <img src="//imgsrc.baidu.com/static/common/icon.gif">
    <img src="//imgsrc.baidu.com/forum/w%3D580/sign=abc/aaa.jpg">
  `;
  const out = extractTiebaImages(post);
  assert.ok(out.includes('https://imgsrc.baidu.com/forum/w%3D580/sign=abc/aaa.jpg'));
  assert.ok(out.includes('https://tiebapic.baidu.com/forum/pic/item/bbb.png'));
  assert.equal(out.length, 2, '静态图标与重复图都要排掉');
});
