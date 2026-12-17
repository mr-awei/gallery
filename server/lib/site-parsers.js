// @ts-check
/**
 * 三个新增采集源的解析纯函数。
 *
 * 抽出来是为了能离线单测：站点改版时先跑 test/site-parsers.test.mjs 就能看出
 * 是哪一步解析不出来了，不用真去撞反爬。所有函数都不做网络请求、不抛网络错。
 */
const IMAGE_EXT = /\.(?:jpe?g|png|webp|gif)(?:\?|$)|\/view\/(?:photo|raw|album)/i;

/** 豆瓣缩略图放大：/view/photo/s_ratio_poster/ → /view/photo/l_ratio_poster/ */
export function upscaleDoubanUrl(raw) {
  const u = String(raw || '');
  return u.replace(/\/view\/photo\/(?:s|m|sq|thumb)_(ratio_[a-z0-9_]+)\//i, '/view/photo/l_$1/');
}

/** Wikimedia Commons 的 MediaWiki API 响应（formatversion=2 时 pages 是数组） */
export function parseCommonsSearch(json, options = {}) {
  const raw = json?.query?.pages;
  const pages = Array.isArray(raw) ? raw : Object.values(raw || {});
  const min = Number(options.minLongSide) || 0;
  const maxBytes = Number(options.maxBytes) || 0;
  const out = [];
  for (const p of pages) {
    const info = Array.isArray(p?.imageinfo) ? p.imageinfo[0] : null;
    if (!info || typeof info.url !== 'string' || !/^https?:\/\//i.test(info.url)) continue;
    const width = Number(info.width) || 0;
    const height = Number(info.height) || 0;
    const long = Math.max(width, height);
    if (min && long > 0 && long < min) continue;
    /**
     * 请求里带了 iiurlwidth，大图会拿到 thumb.wikimedia.org 的缩略地址：
     * Commons 原图动辄 10~20MB，弱网/代理下 20 秒必超时；缩略图体积通常只有 1/3~1/5。
     * 小图（本来就没超过目标宽度）的 thumburl 仍是原图地址，照常使用。
     */
    const thumb = typeof info.thumburl === 'string' && /\/thumb\//i.test(info.thumburl) ? info.thumburl : '';
    const url = thumb || info.url;
    // 没有缩略图可退、原图又超过单张大小上限：下载必然被丢弃，提前跳过
    if (maxBytes && !thumb && Number(info.size) > maxBytes) continue;
    out.push({ url, width, height, title: String(p?.title || '') });
  }
  return out;
}

/** 豆瓣站内搜索页里的图片（影人剧照 / 海报 / 相册缩略图） */
export function extractDoubanImages(html, limit = 60) {
  const text = String(html || '').replace(/\\\//g, '/').replace(/&amp;/g, '&');
  const out = [];
  const seen = new Set();
  for (const m of text.matchAll(/https?:\/\/img\d*\.doubanio\.com\/[^"'\s<>\\]+/gi)) {
    let u = m[0].replace(/&quot;.*$/, '');
    if (!IMAGE_EXT.test(u) || /\/icon\/|favicon|avatar/i.test(u)) continue;
    u = upscaleDoubanUrl(u);
    if (seen.has(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= limit) break;
  }
  return out;
}

/** 豆瓣移动端 rexxar 图片搜索：contents.items[].target.photos[] 里是实拍/原图 */
export function parseDoubanApiSearch(json, limit = 60) {
  const items = Array.isArray(json?.contents?.items) ? json.contents.items : [];
  const out = [];
  const seen = new Set();
  for (const it of items) {
    const t = it?.target;
    if (!t || typeof t !== 'object') continue;
    for (const p of Array.isArray(t.photos) ? t.photos : []) {
      const raw = p?.raw && typeof p.raw.url === 'string' ? p.raw.url : '';
      const large = p?.large && typeof p.large.url === 'string' ? p.large.url : '';
      const normal = p?.normal && typeof p.normal.url === 'string' ? p.normal.url : '';
      let u = raw || large || normal;
      if (!u || !/^https?:\/\//i.test(u)) continue;
      u = u.replace(/^http:\/\//i, 'https://');
      if (/\/icon\/|favicon|avatar/i.test(u)) continue;
      if (seen.has(u)) continue;
      seen.add(u);
      out.push({
        url: u,
        width: Number(p?.raw?.width || p?.large?.width || p?.normal?.width) || 0,
        height: Number(p?.raw?.height || p?.large?.height || p?.normal?.height) || 0,
        title: String(t.abstract || t.card_subtitle || ''),
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/** 贴吧搜索结果页里的帖子 id */
export function extractTiebaThreads(html, limit = 6) {
  const text = String(html || '');
  const out = [];
  for (const m of text.matchAll(/(?:\/p\/|"tid":\s*"?|thread_id=)(\d{8,})/g)) {
    const id = m[1];
    if (!out.includes(id)) out.push(id);
    if (out.length >= limit) break;
  }
  return out;
}

/** 贴吧帖子页里的图片（src / bpic / data-original，含协议相对 URL） */
export function extractTiebaImages(html, limit = 40) {
  const text = String(html || '').replace(/\\\//g, '/').replace(/&amp;/g, '&');
  const out = [];
  const seen = new Set();
  const re = /(?:https?:)?\/\/(?:imgsrc|img|tiebapic|hiphotos)\.baidu\.com\/[^"'\s<>\\]+/gi;
  for (const m of text.matchAll(re)) {
    let u = m[0].replace(/&quot;.*$/, '');
    if (u.startsWith('//')) u = `https:${u}`;
    if (!IMAGE_EXT.test(u) || /\/icon\/|favicon|avatar|\/static\//i.test(u)) continue;
    if (seen.has(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= limit) break;
  }
  return out;
}
