// @ts-check
/**
 * 从详情页 HTML 里挑出「能拿到的最大的那张图」。
 *
 * 使用场景：搜索引擎/列表接口经常只给缩略图（360 的 qhimg t0、搜狐 w_640、
 * 百度 it/u= 的 300×300 占位、必应 mm.bing.net 的 turl），真正的原图在它索引的
 * 那个网页里。点进去之前没人知道页面长什么样，所以这里只做纯解析，网络请求由调用方负责。
 *
 * 打分 = 「可信度」+「估算出来的长边像素」。后者是主导项：
 * - 地址里带 1600x900 / _fw658 / w_640 / !/fh/300 这类尺寸的，按数字算；
 * - 没有尺寸线索时按 srcset 的 w 描述符或 img 的 width/height 属性算；
 * - 都没有则取中性分（宁可交给调度方按下发的顺序试）。
 *
 * 可信度（只在尺寸估不出来时起决定作用）：
 * - <a href> 直指图片：+55（画廊页「点开看原图」的固定写法，通常就是最大那张）
 * - og:image：+55（站长自己声明的封面）
 * - JSON-LD image：+45
 * - twitter:image / link[rel=image_src]：+35
 * - 正文 <img>：+15
 *
 * 负分 / 剔除：文件名或路径像 logo、icon、avatar、sprite、placeholder、广告位，
 * 或已知长边 < 100 的，一律不进候选 —— 它们不是「正文大图」。
 */

const MAX_HTML = 900 * 1024;
/** 已知长边小于这个的，当图标处理 */
const MIN_SIDE = 100;
/** 估不出尺寸时的中性尺寸分：低于它说明明显偏小，高于它说明有明确大图线索 */
const NEUTRAL_SIZE_SCORE = 45;

/** 名字一看就是装饰图/图标，不该当正文大图 */
const NOISE = /(?:^|[/_.-])(?:logo|icon|icons|avatar|sprite|placeholder|pixel|spacer|blank|loading|advert|emoji)(?:[/_.-]|$)/i;
/** 静态资源目录里的东西不是内容图 */
const STATIC = /^\/(?:static|assets|css|js|fonts?|images\/icon)/i;

function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function absolute(raw, base) {
  const u = decodeEntities(String(raw || '').trim());
  if (!u || /^(?:data|blob|javascript|about):/i.test(u)) return '';
  try {
    const abs = new URL(u, base);
    if (!/^https?:$/.test(abs.protocol)) return '';
    if (STATIC.test(abs.pathname)) return '';
    if (/\.svg$/i.test(abs.pathname)) return '';
    return abs.toString();
  } catch {
    return '';
  }
}

/**
 * 从地址里估「长边像素」。估不出来返回 0。
 * 只认确定性的写法，宁可少估也不要瞎估 —— 估错会把小图排到大图前面。
 * @param {string} url
 */
export function estimateLongSide(url) {
  const s = String(url || '');
  let best = 0;
  const take = (n) => {
    const v = Number(n) || 0;
    if (v > best && v <= 20000) best = v;
  };
  // 文件名/路径里的 800x600、-300x200、_640x480、/1200x1200/
  for (const m of s.matchAll(/[_-](\d{2,5})x(\d{2,5})(?=[.\-_/?&#]|$)/g)) take(Math.max(+m[1], +m[2]));
  // 查询参数：?w=1200 / &width=1920 / &size=640
  for (const m of s.matchAll(/[?&](?:w|h|width|height|wid|hei|size|edge)=(\d{2,5})\b/g)) take(+m[1]);
  // 花瓣 _fw658、通用 _w1200 / -h800 / _s1200
  for (const m of s.matchAll(/[_-](?:fw|fh|w|h|s)(\d{2,5})(?=[.\-_/?&#]|$)/gi)) take(+m[1]);
  // 360 / 头条风格：xxx.jpg!/fh/300、xxx.jpg!300
  for (const m of s.matchAll(/!\/(?:fh|fw)\/(\d{2,5})/g)) take(+m[1]);
  for (const m of s.matchAll(/!(\d{2,5})(?=[/?#]|$)/g)) take(+m[1]);
  // 完全没尺寸线索、但名字明显是缩略图的：按小图估（保证大图链接能赢）
  if (!best && /(?:^|[/_.-])(?:thumb|thumbnail|small|mini|icon)(?:[/_.-]|$)/i.test(s)) best = 200;
  return best;
}

/** srcset="a.jpg 300w, b.jpg 1200w" → 最大宽度那条 */
function bestFromSrcset(srcset, base) {
  let best = '';
  let bestW = 0;
  for (const part of String(srcset || '').split(',')) {
    const bits = part.trim().split(/\s+/);
    const url = absolute(bits[0], base);
    if (!url) continue;
    const w = Number((bits[1] || '').replace(/[^\d.]/g, '')) || 0;
    if (w > bestW || !best) {
      bestW = w;
      best = url;
    }
  }
  return { url: best, width: bestW };
}

/**
 * @typedef {{ url: string, score: number, why: string, estimatedLong: number }} Candidate
 */

/**
 * @param {string} html
 * @param {string} pageUrl 详情页地址（用于把相对路径变成绝对地址）
 * @returns {Candidate | null}
 */
export function pickBestImage(html, pageUrl) {
  const src = String(html || '').slice(0, MAX_HTML);
  if (!src) return null;
  /** @type {Map<string, Candidate>} */
  const found = new Map();

  /**
   * @param {string} url
   * @param {number} trust 可信度
   * @param {string} why
   * @param {number} [knownLong] 已从属性/srcset 得知的长边
   */
  const add = (url, trust, why, knownLong = 0) => {
    if (!url) return;
    // 装饰图直接出局：它们永远不该被当成「正文大图」
    if (NOISE.test(url)) return;
    const estimatedLong = Math.max(estimateLongSide(url), Number(knownLong) || 0);
    if (estimatedLong > 0 && estimatedLong < MIN_SIDE) return;
    const sizeScore = estimatedLong > 0 ? Math.min(120, Math.max(10, Math.round(estimatedLong / 16))) : NEUTRAL_SIZE_SCORE;
    const total = trust + sizeScore;
    const prev = found.get(url);
    if (!prev || prev.score < total) found.set(url, { url, score: total, why, estimatedLong });
  };

  // 1) Open Graph / Twitter / link[rel=image_src]
  for (const m of src.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    const prop = (tag.match(/(?:property|name)\s*=\s*["']([^"']+)["']/i) || [])[1] || '';
    const content = (tag.match(/content\s*=\s*["']([^"']*)["']/i) || [])[1] || '';
    const key = prop.toLowerCase();
    if (key === 'og:image' || key === 'og:image:secure_url' || key === 'og:image:url') {
      add(absolute(content, pageUrl), 55, 'og:image');
    } else if (key === 'twitter:image' || key === 'twitter:image:src') {
      add(absolute(content, pageUrl), 35, 'twitter:image');
    }
  }
  for (const m of src.matchAll(/<link\b[^>]*rel\s*=\s*["']image_src["'][^>]*>/gi)) {
    const href = (m[0].match(/href\s*=\s*["']([^"']*)["']/i) || [])[1] || '';
    add(absolute(href, pageUrl), 35, 'link[image_src]');
  }

  // 2) JSON-LD 里的 image（可能是字符串或数组）
  for (const m of src.matchAll(/"image"\s*:\s*("(?:[^"\\]|\\.)+"|\[[^\]]*\])/gi)) {
    const raw = m[1];
    for (const u of raw.matchAll(/"(?:[^"\\]|\\.)+"/g)) {
      const cleaned = u[0].slice(1, -1).replace(/\\\//g, '/');
      add(absolute(cleaned, pageUrl), 45, 'JSON-LD image');
    }
  }

  // 3) <img>：src / data-* / srcset / 尺寸属性
  for (const m of src.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const attr = (name) => {
      const r = new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag);
      return r ? r[1] : '';
    };
    const srcset = bestFromSrcset(attr('srcset') || attr('data-srcset'), pageUrl);
    const raw =
      attr('data-original') ||
      attr('data-original-src') ||
      attr('data-src') ||
      attr('data-lazy-src') ||
      attr('data-full') ||
      attr('data-large') ||
      attr('data-zoom-image') ||
      attr('src');
    const plain = absolute(raw, pageUrl);
    const w = Number(attr('width')) || 0;
    const h = Number(attr('height')) || 0;
    const attrLong = Math.max(w, h);

    const pick = srcset.url || plain;
    if (!pick) continue;
    // srcset 的 w 描述符比 width/height 属性可信（后者常被 CSS 写成展示尺寸）
    const knownLong = Math.max(srcset.width || 0, attrLong);
    add(pick, 15, srcset.url ? 'img srcset' : 'img src', knownLong);
  }

  // 4) 直接指到大图的 <a>：画廊/灯箱页「点开看原图」的固定写法
  for (const m of src.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+\.(?:jpe?g|png|webp|bmp|gif)(?:\?[^"']*)?)["'][^>]*>/gi)) {
    add(absolute(m[1], pageUrl), 55, 'a[href]');
  }

  let best = null;
  for (const item of found.values()) {
    if (!best || item.score > best.score) best = item;
  }
  return best;
}
