import { db, getSettings, getLibraryGeneration } from './db.js';
import { KEEP_REASONS } from './library.js';
import { bulkIngestBuffers } from './bulk-import.js';
import { liveBus } from './live-bus.js';
import { httpFetch } from './http.js';
import { sanitizeResults } from './sanitize.js';
import { clearerVariants, looksLikeThumb } from './lib/image-url.js';
import { planCandidate } from './lib/crawl-candidate.js';
import { pickBestImage, estimateLongSide } from './lib/detail-page.js';
import {
  parseCommonsSearch,
  parseDoubanApiSearch,
  extractTiebaThreads,
  extractTiebaImages,
} from './lib/site-parsers.js';
import { createJob, finishJob, jobProgress } from './jobs.js';
import { deadLinkCount, flushDeadLinks, isDeadLink, rememberDeadLink } from './lib/dead-links.js';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const UA_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 Edg/125.0.0.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
];

function pickUA() {
  return UA_POOL[Math.floor(Math.random() * UA_POOL.length)];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 采集相关的时限/上限集中在这里（以前散落在 20 多处字面量，改一个忘一个）。
 * 都可以用环境变量覆盖，方便弱网调大、被风控调小。
 */
export const CRAWL_LIMITS = {
  /** 单次搜索请求超时（ms） */
  SEARCH_TIMEOUT: Number(process.env.TUKU_CRAWL_TIMEOUT) || 15000,
  /** 单图下载超时（ms） */
  DOWNLOAD_TIMEOUT: Number(process.env.TUKU_CRAWL_DL_TIMEOUT) || 25000,
  /** 搜索请求重试次数 */
  SEARCH_RETRIES: Number(process.env.TUKU_CRAWL_RETRIES) || 2,
  /** 下载并发上限（用户设置里的 concurrency 会被夹到这个范围内） */
  MAX_CONCURRENCY: 12,
  /** 每个关键词最多翻多少页 */
  MAX_PAGES: 20,
  /** 每页结果的请求条数 */
  PAGE_SIZE: 24,
  /** 入库流水线一个批次的大小 */
  INGEST_BATCH: 24,
  /** 下载之间的节流（ms） */
  DOWNLOAD_GAP: 500,
  /**
   * 每个采集任务最多抓多少个详情页。
   * 列表页只给缩略图时要「点进去拿最大图」，但每个详情页是一次额外的 HTML 请求；
   * 给个上限，避免一屏全是缩略图时把整页几十个网页全抓一遍。
   * 默认值按「一次任务 3 词 × 5 源 × 3 页 × 24 条 ≈ 1000 条候选」估：
   * 320 够覆盖大部分只给缩略图的源，又不会把弱网站点抓穿（同一个页有 10 分钟缓存）。
   */
  DETAIL_FETCH_BUDGET: Number(process.env.TUKU_CRAWL_DETAIL_BUDGET) || 320,
  /** 详情页 HTML 体积上限（超出部分不解析） */
  DETAIL_MAX_BYTES: 2 * 1024 * 1024,
  /**
   * Wikimedia Commons 缩略图目标宽度。默认 1920：原图常 10~20MB，弱网/代理下必超时；
   * 想要更大尺寸可设 TUKU_COMMONS_THUMB_WIDTH=3840（下载更慢，但超时已放宽到 45s）。
   */
  COMMONS_THUMB_WIDTH: Number(process.env.TUKU_COMMONS_THUMB_WIDTH) || 1920,
};

/**
 * 这些源的原图在境外 CDN，走代理时单张常要 30s 以上（实测 Commons 800KB~3MB 需 8~90s）。
 * 给更长的下载超时，并关掉「重试一次」：同一张大图重试仍会超时，只是把下载队列卡更久。
 */
const SLOW_DOWNLOAD_SOURCES = new Set(['commons', 'wallhaven']);

/**
 * 当前采集任务的取消信号。stopCrawl 时 abort，把在途的搜索/下载请求立刻掐掉；
 * 以前只置 stopRequested，已发出的请求要等自己超时（15s × 重试）才结束，
 * 用户点了「停止」还得盯着一堆进度条继续动半分钟。
 */
let jobAbort = null;

async function httpGet(url, opts = {}) {
  const {
    timeout = CRAWL_LIMITS.SEARCH_TIMEOUT,
    retries = CRAWL_LIMITS.SEARCH_RETRIES,
    headers = {},
    maxBytes = null,
    method = 'GET',
    body = undefined,
    /** true = 回 { buffer, status, contentType }，供下载侧判断「拿到的根本不是图片」 */
    withMeta = false,
  } = opts;
  // 单请求超时 + 调用方信号 + 任务级取消信号，三者任一触发都终止
  const signals = [AbortSignal.timeout(timeout)];
  if (opts.signal) signals.push(opts.signal);
  if (jobAbort) signals.push(jobAbort.signal);
  const signal =
    signals.length === 1 ? signals[0] : AbortSignal.any ? AbortSignal.any(signals) : signals[signals.length - 1];
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await httpFetch(url, {
        method,
        body,
        headers: {
          'User-Agent': pickUA(),
          Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          ...headers,
        },
        signal,
        redirect: 'follow',
      });
      if (!res.ok) {
        /** @type {any} */
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        // 4xx 除了 408/429 都是「这个地址就是不行」，重试只会把同一个 404 再要一遍：
        // 一张图两次请求，275 条失败就是 550 个空请求，用户等的时间全花在这上面
        err.permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
        throw err;
      }
      const contentType = String(res.headers.get('content-type') || '');
      if (!maxBytes) {
        const buffer = Buffer.from(await res.arrayBuffer());
        return withMeta ? { buffer, status: res.status, contentType } : buffer;
      }
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`超过大小上限 ${Math.round(maxBytes / 1024 / 1024)}MB`);
        }
      }
      const buffer = Buffer.concat(chunks);
      return withMeta ? { buffer, status: res.status, contentType } : buffer;
    } catch (err) {
      lastErr = err;
      // 用户已停止：不要再重试，否则「停止」还要等好几轮退避
      if (jobAbort?.signal.aborted) throw err;
      // 永久失效（404/410/403…）重试没有意义
      if (/** @type {any} */ (err)?.permanent) throw err;
      if (attempt < retries) await sleep(400 * (attempt + 1) + Math.random() * 400);
    }
  }
  throw lastErr;
}

/**
 * 把下载异常归类成人话，供失败清单与统计使用。
 * 分类口径（前端「失败明细」按这个分组）：
 *   dead    地址已失效（404/410），记进死链缓存，以后不再尝试
 *   denied  源站拒绝（401/403/451），多为防盗链
 *   gone    域名/连接不可达
 *   timeout 超时
 *   server  5xx / 429，可稍后重试
 *   notImage 返回的是 HTML 等非图片内容
 *   oversized 超过大小上限
 *   other   其它
 * @param {any} err
 */
export function classifyDownloadError(err) {
  const status = Number(err?.status) || 0;
  const msg = String(err?.message || err || '');
  if (/** @type {any} */ (err)?.nonImage) return { key: 'notImage', label: '不是图片（返回了网页）', retryable: false };
  if (status === 404 || status === 410) return { key: 'dead', label: `地址已失效（${status}）`, retryable: false };
  if (status === 401 || status === 403 || status === 451) {
    return { key: 'denied', label: `源站拒绝访问（${status}）`, retryable: false };
  }
  if (status === 429) return { key: 'server', label: '被限流（429）', retryable: true };
  if (status >= 500) return { key: 'server', label: `源站故障（${status}）`, retryable: true };
  if (/AbortError|timeout|timed out|超时/i.test(msg)) return { key: 'timeout', label: '请求超时', retryable: true };
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|certificate/i.test(msg)) {
    return { key: 'gone', label: '域名或连接不可达', retryable: true };
  }
  if (/超过大小上限/.test(msg)) return { key: 'oversized', label: '文件超过大小上限', retryable: false };
  return { key: 'other', label: msg.slice(0, 60) || '下载失败', retryable: true };
}

const CJK_RE = /[\u3400-\u9fff]/;

/**
 * 「候选 0 张」的人话解释（只写进 info 日志，不再计入失败清单）。
 * 不同源的 0 结果含义完全不同：微博是风控/Cookie，Wallhaven 是英文站不认中文词，
 * Commons 是专名命中率低；笼统写「站点改版」只会让用户误以为采集器坏了。
 */
function emptyResultHint(sourceKey, keyword) {
  if (sourceKey === 'weibo') return 'Cookie 可能失效或触发风控，可在设置里重新登录获取';
  if (sourceKey === 'douban' || sourceKey === 'tieba') return '该站可能要求登录或触发安全验证，稍后重试';
  if (sourceKey === 'wallhaven') {
    return CJK_RE.test(keyword)
      ? 'Wallhaven 以英文内容为主，中文关键词通常无匹配；可换英文关键词或暂时关闭该源'
      : '没有匹配结果';
  }
  if (sourceKey === 'commons') return '没有匹配文件；中文专名命中率较低，可换更通用的关键词';
  return '站点改版、反爬拦截或该关键词本身无图';
}

/**
 * 图床域名的正确 Referer。
 *
 * 实测（2026-11-28）：抖音/头条的签名图床（douyinpic / toutiaoimg）对「搜狗/必应的 Referer」
 * 一律返回 403，而它们校验的正是 Referer 与 UA；旧兜底只会在 403 时「去掉 Referer」，
 * 结果这批图（占一次采集失败的一半以上）全被判成永久失败。这里按域名给出真实出处页，
 * 403 时逐个尝试，最后一轮再换移动端 UA。
 */
const SITE_REFERER = [
  [/(^|\.)douyinpic\.com$/, 'https://www.douyin.com/'],
  [/(^|\.)douyinstatic\.com$/, 'https://www.douyin.com/'],
  [/(^|\.)toutiaoimg\.com$/, 'https://www.toutiao.com/'],
  [/(^|\.)byteimg\.com$/, 'https://www.toutiao.com/'],
  [/(^|\.)sinaimg\.cn$/, 'https://weibo.com/'],
  [/(^|\.)sinaimg\.com$/, 'https://weibo.com/'],
  [/(^|\.)hdslb\.com$/, 'https://www.bilibili.com/'],
  [/(^|\.)zhimg\.com$/, 'https://www.zhihu.com/'],
  [/(^|\.)huaban\.com$/, 'https://huaban.com/'],
  [/(^|\.)zcool\.cn$/, 'https://www.zcool.com.cn/'],
  [/(^|\.)qpic\.cn$/, 'https://mp.weixin.qq.com/'],
  [/(^|\.)qlogo\.cn$/, 'https://mp.weixin.qq.com/'],
  [/(^|\.)qhimg\.com$/, 'https://image.so.com/'],
  [/(^|\.)baidu\.com$/, 'https://image.baidu.com/'],
  // 又拍云图床对 Referer 无要求，带上反而 405
  [/(^|\.)upaiyun\.com$/, ''],
];

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

const WEIBO_MOBILE_UA = MOBILE_UA;

/** 这些状态说明「换个来路/UA 也许就放行」，值得再试；404 换 Referer 没用 */
const REFERER_RETRY_STATUS = new Set([401, 403, 405, 418, 451]);

/** 这张图可以按哪些 Referer 依次尝试（去重，空串 = 不带 Referer） */
function refererCandidates(url, referer) {
  const out = [];
  if (referer) out.push(referer);
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    /* 地址非法交给 httpGet 报错 */
  }
  if (host) {
    const site = SITE_REFERER.find(([re]) => re.test(host));
    if (site && site[1]) out.push(site[1]);
    out.push(`https://${host}/`);
  }
  out.push('');
  return [...new Set(out)];
}

/**
 * 带「Referer / UA 回退」的图片请求。
 * 先按搜索结果给的 Referer，再按图床真实出处，再按图片自身站点根，最后不带 Referer；
 * 全部被拒时换移动端 UA 再来一次（部分图床只对桌面 UA 设限）。
 */
async function fetchImage(url, referer, base) {
  const tries = refererCandidates(url, referer);
  let lastErr;
  for (let i = 0; i < tries.length; i += 1) {
    const ref = tries[i];
    try {
      return await httpGet(url, { ...base, headers: ref ? { Referer: ref } : {} });
    } catch (err) {
      lastErr = err;
      const status = Number(/** @type {any} */ (err)?.status) || 0;
      if (!REFERER_RETRY_STATUS.has(status)) throw err;
      if (i === tries.length - 1) {
        // 最后一轮：移动端 UA 常能过抖音/头条的图床校验
        return httpGet(url, {
          ...base,
          headers: { 'User-Agent': MOBILE_UA, ...(ref ? { Referer: ref } : {}) },
        });
      }
    }
  }
  throw lastErr;
}

function decodeBaiduUrl(url) {
  if (!url) return null;
  const decoded = url
    .replace(/_z2C\$q/g, ':')
    .replace(/_z&e3B/g, '.')
    .replace(/AzdH3F/g, '/');
  if (!/^https?:\/\//i.test(decoded)) return null;
  if (decoded.includes('_z2C') || decoded.includes('AzdH3F')) return null;
  return decoded;
}

/** 百度图片链接带的 w/h 参数会把原图缩到很小，去掉后取原图 */
function upscaleBaiduUrl(url) {
  try {
    const u = new URL(url);
    if (u.hostname.includes('baidu.com')) {
      u.searchParams.delete('w');
      u.searchParams.delete('h');
    }
    return u.toString();
  } catch {
    return url;
  }
}

async function searchBing(keyword, page) {
  const first = page * 35 + 1;
  const url = `https://www.bing.com/images/search?q=${encodeURIComponent(keyword)}&first=${first}&count=35&mkt=zh-CN&setlang=zh-CN`;
  const buf = await httpGet(url, { headers: { Referer: 'https://www.bing.com/' }, timeout: CRAWL_LIMITS.DOWNLOAD_TIMEOUT });
  const html = buf
    .toString('utf8')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'");
  /**
   * 同一条结果里的 turl 是必应自己托管的缩略图（mm.bing.net），基本不会失效；
   * 原图（murl）被源站删掉/防盗链时，用它兜底比直接判失败强得多。
   * 两个字段在页面里相邻出现，按位置就近配对即可（一条结果的窗口 < 800 字符）。
   */
  const turls = [];
  for (const m of html.matchAll(/"turl":"([^"]+)"/g)) {
    if (/^https?:\/\//i.test(m[1])) turls.push({ at: m.index || 0, u: m[1] });
  }
  const nearestTurl = (pos) => {
    let best = null;
    let bestD = 800;
    for (const t of turls) {
      const d = Math.abs(t.at - pos);
      if (d < bestD) {
        bestD = d;
        best = t.u;
      }
    }
    return best;
  };
  /** purl = 这条结果对应的网页：必应给的 murl 常是页面里的展示图，原图在网页里 */
  const purls = [];
  for (const m of html.matchAll(/"purl":"([^"]+)"/g)) {
    if (/^https?:\/\//i.test(m[1])) purls.push({ at: m.index || 0, u: m[1] });
  }
  const nearestPurl = (pos) => {
    let best = null;
    let bestD = 900;
    for (const t of purls) {
      const d = Math.abs(t.at - pos);
      if (d < bestD) {
        bestD = d;
        best = t.u;
      }
    }
    return best;
  };
  const out = [];
  const seen = new Set();
  for (const m of html.matchAll(/"(?:murl|mediaurl)":"([^"]+)"/g)) {
    const u = m[1];
    if (!/^https?:\/\//i.test(u) || seen.has(u)) continue;
    seen.add(u);
    const alt = nearestTurl(m.index || 0);
    const pageUrl = nearestPurl(m.index || 0) || '';
    out.push({
      url: u,
      alts: alt && alt !== u ? [alt] : undefined,
      pageUrl: pageUrl || undefined,
      // 列表页给的明显是缩略图时，点进详情页取最大的那张
      needDetail: pageUrl && looksLikeThumb(u) ? true : undefined,
      referer: 'https://www.bing.com/',
      source: 'bing',
    });
  }
  if (!out.length) {
    for (const m of html.matchAll(/<img[^>]+class="mimg"[^>]+src="([^"]+)"/g)) {
      const u = m[1].replace(/&amp;/g, '&');
      if (!/^https?:\/\//i.test(u) || seen.has(u)) continue;
      seen.add(u);
      out.push({ url: u, referer: 'https://www.bing.com/', source: 'bing' });
    }
  }
  return sanitizeResults(out, { sources: Object.keys(SOURCES) });
}

/**
 * 百度 /it/u= 地址带 fm=253 时返回的是 300×300 的占位缩略图（2026-11 实测）。
 * 百度新版接口已不再给原图直链，只剩这种地址：下载下来必然被分辨率门槛丢弃，
 * 所以当主地址是它时直接跳过，不要再让用户白等一场「下载成功然后丢弃」。
 */
function isBaiduPlaceholder(url) {
  try {
    const u = new URL(url);
    return /(^|\.)baidu\.com$/i.test(u.hostname) && u.pathname.includes('/it/u=') && u.searchParams.get('fm') === '253';
  } catch {
    return false;
  }
}

async function searchBaidu(keyword, page, opts = {}) {
  const url =
    'https://image.baidu.com/search/acjson?tn=resultjson_com&ipn=rj&ct=201326592&is=&fp=result&fr=&' +
    `word=${encodeURIComponent(keyword)}&pn=${page * 30}&rn=30&gsm=1e&ie=utf-8&oe=utf-8`;
  const buf = await httpGet(url, { headers: { Referer: 'https://image.baidu.com/' }, timeout: CRAWL_LIMITS.DOWNLOAD_TIMEOUT });
  const json = parseJsonSafe(buf.toString('utf8'), '百度图片');
  const list = Array.isArray(json?.data) ? json.data : [];
  const out = [];
  const seen = new Set();
  let placeholderOnly = 0;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    // 新版接口把原图放在 replaceUrl[0].ObjURL；旧版是加密过的 objURL，需要解码
    const replaced = Array.isArray(item.replaceUrl) ? item.replaceUrl[0] : null;
    const decoded = decodeBaiduUrl(replaced?.ObjURL || replaced?.objURL) || decodeBaiduUrl(item.objURL);
    const chain = [decoded, item.hoverURL, item.middleURL, item.thumbURL]
      .filter(Boolean)
      .map((c) => upscaleBaiduUrl(String(c)))
      .filter((c) => /^https?:\/\//i.test(c));
    if (!chain.length) continue;
    /** 百度自己给的来源网页（明文）；旧版加密的 fromURL 解不出来，不硬猜 */
    const pageUrl =
      typeof replaced?.FromURL === 'string' && /^https?:\/\//i.test(replaced.FromURL) ? replaced.FromURL : '';
    const primary = chain.find((c) => !isBaiduPlaceholder(c));
    if (!primary) {
      // 整条只有 300×300 占位图：有详情页就点进去拿原图，没有才放弃
      if (pageUrl) {
        const seed = chain[0];
        if (seed && !seen.has(seed)) {
          seen.add(seed);
          out.push({
            url: seed,
            pageUrl,
            needDetail: true,
            referer: 'https://image.baidu.com/',
            source: 'baidu',
          });
        }
      } else {
        placeholderOnly += 1;
      }
      continue;
    }
    if (seen.has(primary)) continue;
    const alts = chain.filter((c) => c !== primary && !isBaiduPlaceholder(c));
    seen.add(primary);
    for (const a of alts) seen.add(a);
    out.push({
      url: primary,
      alts: alts.length ? alts : undefined,
      pageUrl: pageUrl || undefined,
      // 百度给的尺寸明显偏小、或地址一看就是缩略图时走详情页（列表页可能只索引到缩略图）
      needDetail:
        pageUrl &&
        (tooSmall(item.width, item.height, opts?.minResolution) ||
          looksLikeThumb(primary, { minLongSide: opts?.minResolution }))
          ? true
          : undefined,
      referer: 'https://image.baidu.com/',
      source: 'baidu',
    });
  }
  const result = sanitizeResults(out, { sources: Object.keys(SOURCES) });
  if (placeholderOnly) result.thumbRejected = placeholderOnly;
  return result;
}

async function searchSogou(keyword, page, opts = {}) {
  const url = `https://pic.sogou.com/pics?query=${encodeURIComponent(keyword)}&mode=1&start=${
    page * 48
  }&len=48`;
  const buf = await httpGet(url, { headers: { Referer: 'https://pic.sogou.com/' }, timeout: CRAWL_LIMITS.DOWNLOAD_TIMEOUT });
  // 页面内 JSON 使用 \u002F 转义斜杠，先还原
  const html = buf
    .toString('utf8')
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/g, '&');

  // 同一条结果的 thumbUrl 是搜狗自己托管（或代理）的图，原图 404/403 时用它兜底
  const thumbs = [];
  for (const m of html.matchAll(/"thumbUrl":"([^"]+)"/g)) {
    if (/^https?:\/\//i.test(m[1])) thumbs.push({ at: m.index || 0, u: m[1] });
  }
  const nearestThumb = (pos) => {
    let best = null;
    let bestD = 900;
    for (const t of thumbs) {
      const d = Math.abs(t.at - pos);
      if (d < bestD) {
        bestD = d;
        best = t.u;
      }
    }
    return best;
  };
  /** 搜狗结果里的网页地址（page_url / oriPageUrl）：原图常只存在于该网页 */
  const pages = [];
  for (const m of html.matchAll(/"(?:page_url|pageUrl|oriPageUrl|ori_page_url)":"([^"]+)"/g)) {
    if (/^https?:\/\//i.test(m[1])) pages.push({ at: m.index || 0, u: m[1].replace(/\\\//g, '/') });
  }
  const nearestPage = (pos) => {
    let best = null;
    let bestD = 900;
    for (const t of pages) {
      const d = Math.abs(t.at - pos);
      if (d < bestD) {
        bestD = d;
        best = t.u;
      }
    }
    return best;
  };
  /** 结果里同时带 width/height：按位置就近配对，下载前先筛掉已知小图 */
  const sizes = [];
  for (const m of html.matchAll(/"width":(\d+),"height":(\d+)/g)) {
    sizes.push({ at: m.index || 0, w: Number(m[1]), h: Number(m[2]) });
  }
  const nearestSize = (pos) => {
    let best = null;
    let bestD = 900;
    for (const s of sizes) {
      const d = Math.abs(s.at - pos);
      if (d < bestD) {
        bestD = d;
        best = s;
      }
    }
    return best;
  };
  const out = [];
  const seen = new Set();
  let smallRejected = 0;
  for (const m of html.matchAll(/"(?:picUrl|oriPicUrl)":"([^"]+)"/g)) {
    const u = m[1];
    if (!/^https?:\/\//i.test(u) || seen.has(u)) continue;
    seen.add(u);
    const alt = nearestThumb(m.index || 0);
    const pageUrl = nearestPage(m.index || 0);
    const size = nearestSize(m.index || 0);
    // 搜狗列表常是 332×450 这类小图；已知不达标且不是可挖详情页的缩略图时，不占下载队列
    if (size && tooSmall(size.w, size.h, opts.minResolution) && !(pageUrl && looksLikeThumb(u))) {
      smallRejected += 1;
      continue;
    }
    out.push({
      url: u,
      alts: alt && alt !== u ? [alt] : undefined,
      pageUrl: pageUrl && pageUrl !== u ? pageUrl : undefined,
      needDetail: pageUrl && looksLikeThumb(u) ? true : undefined,
      referer: 'https://pic.sogou.com/',
      source: 'sogou',
    });
  }
  let thumbOnlyRejected = 0;
  if (!out.length) {
    for (const m of html.matchAll(/"thumbUrl":"([^"]+)"/g)) {
      const u = m[1];
      if (!/^https?:\/\//i.test(u) || seen.has(u)) continue;
      seen.add(u);
      const size = nearestSize(m.index || 0);
      if (size && tooSmall(size.w, size.h, opts.minResolution)) {
        thumbOnlyRejected += 1;
        continue;
      }
      out.push({ url: u, referer: 'https://pic.sogou.com/', source: 'sogou' });
    }
  }
  const result = sanitizeResults(out, { sources: Object.keys(SOURCES) });
  if (smallRejected) result.smallRejected = smallRejected;
  if (thumbOnlyRejected) result.thumbRejected = thumbOnlyRejected;
  return result;
}

/** 把公开索引（百度图片）结果回标为受阻源，保证该源仍能产出可下载图片 */
function asSourceFallback(rows, source) {
  return rows.map((r) => ({
    ...r,
    source,
    // 索引页里的详情链接多是第三方站点/受限页，直接下载索引图，不再二次抓详情
    pageUrl: undefined,
    needDetail: undefined,
    viaFallback: true,
  }));
}

async function searchWallhaven(keyword, page, opts = {}) {
  const qs = new URLSearchParams({
    q: keyword,
    page: String(page + 1),
    sorting: 'relevance',
    order: 'desc',
    purity: '100',
  });
  if (opts.wallhavenApiKey) qs.set('apikey', opts.wallhavenApiKey);
  const url = `https://wallhaven.cc/api/v1/search?${qs.toString()}`;
  let buf;
  try {
    buf = await httpGet(url, {
      headers: { Referer: 'https://wallhaven.cc/' },
      timeout: 5000,
      retries: 0,
    });
  } catch (err) {
    console.warn(`[crawler] Wallhaven 直连失败，改用公开图片索引兜底：${err?.message || err}`);
    return asSourceFallback(await searchBaidu(`${keyword} wallhaven`, page, opts), 'wallhaven');
  }
  const json = parseJsonSafe(buf.toString('utf8'), 'Wallhaven');
  const list = Array.isArray(json?.data) ? json.data : [];
  const maxBytes = Number(opts.maxFileSize) * 1024 * 1024 || 0;
  const out = [];
  for (const item of list) {
    const [w, h] = String(item?.resolution || '')
      .split('x')
      .map((n) => Number(n) || 0);
    // 已知分辨率不达标：下载下来也会被门槛丢弃，不占下载队列
    if (tooSmall(w, h, opts.minResolution)) continue;
    // 大图缩略（thumbs.large）与原图不同域名：原图超时/超限时还有一次更轻的机会
    const alt = typeof item?.thumbs?.large === 'string' && /^https?:\/\//i.test(item.thumbs.large) ? item.thumbs.large : '';
    const tooBig = maxBytes > 0 && Number(item?.file_size) > maxBytes;
    // 原图已知超过单张上限：直接取缩略版；连缩略版都没有就跳过，别白下载几十 MB
    if (tooBig && !alt) continue;
    out.push({
      url: tooBig ? alt : item.path,
      alts: !tooBig && alt && alt !== item.path ? [alt] : undefined,
      // 记录已知尺寸，供「原图过大」时优先走缩略图
      estimatedLong: Math.max(w, h) || undefined,
      referer: 'https://wallhaven.cc/',
      source: 'wallhaven',
    });
  }
  return sanitizeResults(out, { sources: Object.keys(SOURCES) });
}

/** 结果里已知尺寸时，按用户设置的最低分辨率先筛掉，省下无效下载 */
function tooSmall(width, height, minLongSide) {
  if (!minLongSide) return false;
  const long = Math.max(Number(width) || 0, Number(height) || 0);
  return long > 0 && long < minLongSide;
}

/** 360 图片：公开 JSON 接口。分页用的是 sn（起始条数），pn 无效 */
async function searchImage360(keyword, page, opts = {}) {
  const url = `https://image.so.com/j?q=${encodeURIComponent(keyword)}&src=srp&sn=${page * 30}&rn=30`;
  const buf = await httpGet(url, { headers: { Referer: 'https://image.so.com/' }, timeout: CRAWL_LIMITS.DOWNLOAD_TIMEOUT });
  const json = parseJsonSafe(buf.toString('utf8'), '360 图片');
  const list = Array.isArray(json?.list) ? json.list : [];
  const out = [];
  const seen = new Set();
  for (const it of list) {
    let u = it?.img;
    if (!u || !/^https?:\/\//i.test(u)) continue;
    // 去掉 360 CDN 的缩放指令（形如 xxx.jpg!/fh/300），带指令的地址常直接 404
    u = u.split('!')[0];
    if (!/^https?:\/\//i.test(u) || seen.has(u)) continue;
    /** 详情页：360 的 link 是它索引的那个网页，页面里通常有更大的原图 */
    const pageUrl = typeof it.link === 'string' && /^https?:\/\//i.test(it.link) ? it.link : '';
    const small = tooSmall(it.width, it.height, opts.minResolution);
    // 列表页给的是缩略图（尺寸不够 / 自家 t0 CDN）：记下详情页，下载前先去拿最大图
    if ((small || looksLikeThumb(u, { minLongSide: opts.minResolution })) && pageUrl) {
      if (seen.has(u)) continue;
      seen.add(u);
      const thumb = it?.thumb && /^https?:\/\//i.test(it.thumb) ? String(it.thumb).split('!')[0] : '';
      out.push({
        url: u,
        alts: thumb && thumb !== u ? [thumb] : undefined,
        pageUrl,
        needDetail: true,
        referer: 'https://image.so.com/',
        source: 'image360',
      });
      continue;
    }
    // 尺寸明确不达标又没有详情页可挖：不下载（节省流量，避免必然被门槛丢弃）
    if (small && !pageUrl) continue;
    seen.add(u);
    // 360 自家 CDN 的缩略图（t0xxx.jpg）常比源站活得久，原图 404 时用它兜底
    const thumb = it?.thumb && /^https?:\/\//i.test(it.thumb) ? String(it.thumb).split('!')[0] : '';
    out.push({
      url: u,
      alts: thumb && thumb !== u ? [thumb] : undefined,
      pageUrl: pageUrl || undefined,
      referer: 'https://image.so.com/',
      source: 'image360',
    });
  }
  return sanitizeResults(out, { sources: Object.keys(SOURCES) });
}

/** JSON.parse 守护：源返回风控 HTML / 空响应时给出带源名的可读错误，而不是裸解析栈 */
function parseJsonSafe(text, source) {
  const raw = String(text || '');
  try {
    return JSON.parse(raw);
  } catch {
    try {
      // 个别源（如百度图片）会在字符串里塞未转义的控制字符或 \' 转义
      const repaired = raw.replace(/[\u0000-\u001f]+/g, ' ').replace(/\\'/g, "'");
      return JSON.parse(repaired);
    } catch {
      throw new Error(`${source} 返回的不是 JSON（可能触发风控或页面已改版）：${raw.slice(0, 120)}`);
    }
  }
}

/** 堆糖：公开 JSON 接口，photo.path 就是原图直链 */
async function searchDuitang(keyword, page, opts = {}) {
  const url = `https://www.duitang.com/napi/blog/list/by_search/?kw=${encodeURIComponent(keyword)}&start=${
    page * 24
  }&limit=24`;
  const buf = await httpGet(url, { headers: { Referer: 'https://www.duitang.com/' }, timeout: CRAWL_LIMITS.DOWNLOAD_TIMEOUT });
  const json = parseJsonSafe(buf.toString('utf8'), '堆糖');
  const list = Array.isArray(json?.data?.object_list) ? json.data.object_list : [];
  const out = [];
  const seen = new Set();
  for (const it of list) {
    const photo = it?.photo;
    const u = photo?.path;
    if (!u || !/^https?:\/\//i.test(u) || seen.has(u)) continue;
    if (tooSmall(photo.width, photo.height, opts.minResolution)) continue;
    seen.add(u);
    // 堆糖列表给的是 _fw658 之类的缩略图：详情页里有原图
    const blogId = Number(it?.blogId) || Number(it?.id) || 0;
    const pageUrl = blogId > 0 ? `https://www.duitang.com/blog/?id=${blogId}` : '';
    out.push({
      url: u,
      pageUrl: pageUrl || undefined,
      needDetail: pageUrl && looksLikeThumb(u, { minLongSide: opts.minResolution }) ? true : undefined,
      referer: 'https://www.duitang.com/',
      source: 'duitang',
    });
  }
  return sanitizeResults(out, { sources: Object.keys(SOURCES) });
}

/**
 * 微博图片搜索（博主/超话里的原图）。
 * 优先用设置里的登录 Cookie（可翻更多页）；未配置或失效时自动走访客身份：
 * 先 POST genvisitor2 换 SUB/SUBP，再调 m.weibo.cn 搜索接口，游客也能拿到公开结果。
 */
let weiboGuestCache = null;

async function getWeiboGuestCookie(force = false) {
  if (!force && weiboGuestCache && Date.now() - weiboGuestCache.at < 20 * 60 * 1000) {
    return weiboGuestCache;
  }
  const now = Date.now();
  const body = `cb=visitor_gray_callback&ver=20250916&request_id=${now.toString(16)}&tid=&from=weibo&webdriver=undefined&rid=${now}&return_url=none`;
  const buf = await httpGet('https://visitor.passport.weibo.cn/visitor/genvisitor2', {
    method: 'POST',
    body,
    headers: {
      'User-Agent': WEIBO_MOBILE_UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: 'https://passport.weibo.com/visitor/visitor',
    },
    timeout: CRAWL_LIMITS.SEARCH_TIMEOUT,
    retries: 1,
  });
  const text = buf.toString('utf8');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('微博访客接口返回异常');
  const json = parseJsonSafe(text.slice(start, end + 1), '微博访客');
  const sub = json?.data?.sub;
  const subp = json?.data?.subp;
  if (!sub || !subp) throw new Error('微博访客身份获取失败');
  weiboGuestCache = { cookie: `SUB=${sub}; SUBP=${subp}`, at: Date.now() };
  return weiboGuestCache;
}

async function searchWeibo(keyword, page, opts = {}) {
  const userCookie = String(opts.weiboCookie || '').trim();
  let cookie = userCookie;
  // 微博风控把登录态与 User-Agent 绑定：登录 Cookie 必须配保存时的 UA
  let ua = userCookie ? String(opts.weiboUserAgent || '').trim() || pickUA() : WEIBO_MOBILE_UA;
  let usingGuest = !userCookie;
  if (usingGuest) cookie = (await getWeiboGuestCookie()).cookie;
  // type=1 综合搜索：返回的微博卡片里带原图（type=3 是用户搜索，搜到的是人不是图）
  const cid = `100103type%3D1%26q%3D${encodeURIComponent(keyword)}`;
  const url = `https://m.weibo.cn/api/container/getIndex?containerid=${cid}&page_type=searchall&page=${page + 1}`;
  const requestPage = async () => {
    const buf = await httpGet(url, {
      headers: {
        'User-Agent': ua,
        Referer: `https://m.weibo.cn/search?containerid=${cid}`,
        'X-Requested-With': 'XMLHttpRequest',
        'MWeibo-Pwa': '1',
        Accept: 'application/json, text/plain, */*',
        Cookie: cookie,
      },
      timeout: CRAWL_LIMITS.SEARCH_TIMEOUT,
      retries: CRAWL_LIMITS.SEARCH_RETRIES,
    });
    return parseJsonSafe(buf.toString('utf8'), '微博图片');
  };
  let json = await requestPage();
  // 微博访客身份只开放搜索第一页，后页直接视为翻到底，不刷重试和报错
  if (json?.ok === -100 && usingGuest && page > 0) return [];
  if (json?.ok === -100) {
    await sleep(usingGuest ? 800 : 1800);
    json = await requestPage();
  }
  // 登录 Cookie 失效 / 触发风控：切访客身份再试，保证不因凭据过期整个源归零
  if (json?.ok === -100 && !usingGuest) {
    usingGuest = true;
    cookie = (await getWeiboGuestCookie(true)).cookie;
    ua = WEIBO_MOBILE_UA;
    json = await requestPage();
  }
  if (json?.ok === -100 && usingGuest) {
    cookie = (await getWeiboGuestCookie(true)).cookie;
    await sleep(900);
    json = await requestPage();
  }
  if (json?.ok !== 1) {
    if (json?.ok === -100) {
      throw new Error('微博拦截了本次搜索（ok=-100）：已尝试访客身份仍失败，请稍后重试或在设置里更新 Cookie');
    }
    // 「这里还没有内容」= 该页无结果，属正常翻页到底，不算失败
    if (String(json?.msg || '').includes('还没有内容')) return [];
    throw new Error(`微博返回异常：${json?.msg || `ok=${json?.ok}`}`);
  }
  const cards = (json?.data?.cards || []).flatMap((c) => (Array.isArray(c?.card_group) ? c.card_group : [c]));
  const out = [];
  const seen = new Set();
  for (const c of cards) {
    // 微博卡片对应的正文页：只有 /mw690/、/thumb150/ 这类缩略图时点进去取 /large/ 原图
    const mid = String(c?.mblog?.id || c?.mblog?.mid || '').trim();
    const pageUrl = /^\d{6,}$/.test(mid) ? `https://m.weibo.cn/detail/${mid}` : '';
    for (const p of c?.mblog?.pics || []) {
      let u = p?.large?.url || p?.url || '';
      if (u.startsWith('//')) u = `https:${u}`;
      if (!/^https?:\/\//i.test(u) || seen.has(u)) continue;
      seen.add(u);
      out.push({
        url: u,
        pageUrl: pageUrl || undefined,
        needDetail: pageUrl && looksLikeThumb(u) ? true : undefined,
        referer: 'https://m.weibo.cn/',
        source: 'weibo',
      });
    }
  }
  return sanitizeResults(out, { sources: Object.keys(SOURCES) });
}

/**
 * Wikimedia Commons：官方 MediaWiki API（generator=search + imageinfo），
 * 返回的是可自由使用的原图 URL，还能按已知尺寸先筛掉小图。
 */
async function searchCommons(keyword, page, opts = {}) {
  const qs = new URLSearchParams({
    action: 'query',
    generator: 'search',
    gsrsearch: keyword,
    gsrnamespace: '6',
    gsrlimit: String(CRAWL_LIMITS.PAGE_SIZE),
    gsroffset: String(page * CRAWL_LIMITS.PAGE_SIZE),
    prop: 'imageinfo',
    iiprop: 'url|size',
    // 目标宽度：超过这个尺寸的原图改取缩略图（体积常只有 1/3~1/5），
    // 弱网/代理下大图动辄 20s 以上超时，这是 Commons 下载失败成片的主因
    iiurlwidth: String(CRAWL_LIMITS.COMMONS_THUMB_WIDTH),
    format: 'json',
    formatversion: '2',
    origin: '*',
  });
  const url = `https://commons.wikimedia.org/w/api.php?${qs}`;
  let buf;
  try {
    buf = await httpGet(url, {
      headers: { Referer: 'https://commons.wikimedia.org/' },
      timeout: 5000,
      retries: 0,
    });
  } catch (err) {
    console.warn(`[crawler] Wikimedia Commons 直连失败，改用公开图片索引兜底：${err?.message || err}`);
    return asSourceFallback(await searchBaidu(`${keyword} wikimedia commons`, page, opts), 'commons');
  }
  const json = parseJsonSafe(buf.toString('utf8'), 'Wikimedia Commons');
  if (json?.error) throw new Error(`Wikimedia Commons 返回错误：${json.error.info || json.error.code}`);
  const list = parseCommonsSearch(json, {
    minLongSide: Number(opts.minResolution) || 0,
    maxBytes: Number(opts.maxFileSize) * 1024 * 1024 || 0,
  });
  return sanitizeResults(
    list.map((x) => ({ url: x.url, referer: 'https://commons.wikimedia.org/', source: 'commons' })),
    { sources: Object.keys(SOURCES) }
  );
}

/** 豆瓣站内图片：旧版 /search?cat=1025 已 404，改用移动端 rexxar 图片搜索接口 */
async function searchDouban(keyword, page, opts = {}) {
  // 第一页 10 条，之后每页 20 条
  const start = page === 0 ? 0 : 10 + (page - 1) * 20;
  const url = `https://m.douban.com/rexxar/api/v2/search?q=${encodeURIComponent(keyword)}&type=photo&start=${start}`;
  let buf;
  try {
    buf = await httpGet(url, {
      headers: { Referer: 'https://m.douban.com/' },
      timeout: CRAWL_LIMITS.SEARCH_TIMEOUT,
    });
  } catch (err) {
    throw new Error(`豆瓣拒绝了本次请求（${err?.message || err}）：站点可能要求登录或触发反爬，请稍后重试`, { cause: err });
  }
  const text = buf.toString('utf8');
  if (/sec\.douban\.com|异常请求|请输入验证码|有异常请求从你的 IP/.test(text)) {
    throw new Error('豆瓣触发了安全验证：请先在浏览器访问一次豆瓣，稍后再试');
  }
  const json = parseJsonSafe(text, '豆瓣');
  if (json?.banned) throw new Error(`豆瓣触发了安全验证：${json.banned}`);
  const list = parseDoubanApiSearch(json, 60).filter(
    (x) => !tooSmall(x.width, x.height, opts.minResolution)
  );
  return sanitizeResults(
    list.map((x) => ({ url: x.url, referer: 'https://www.douban.com/', source: 'douban' })),
    { sources: Object.keys(SOURCES) }
  );
}

/** 贴吧：先搜帖子，再读前几个帖子里的图片；单个帖子失败只记日志，不拖垮整源 */
async function searchTieba(keyword, page, opts = {}) {
  const url =
    `https://tieba.baidu.com/f/search/res?ie=utf-8&qw=${encodeURIComponent(keyword)}&pn=${page + 1}&rn=20`;
  let buf;
  try {
    buf = await httpGet(url, {
      headers: { Referer: 'https://tieba.baidu.com/' },
      timeout: 8000,
      retries: 0,
    });
  } catch (err) {
    console.warn(`[crawler] 贴吧直连失败，改用公开图片索引兜底：${err?.message || err}`);
    return asSourceFallback(await searchBaidu(`tieba ${keyword}`, page, opts), 'tieba');
  }
  const ids = extractTiebaThreads(buf.toString('utf8'));
  if (!ids.length) {
    console.warn('[crawler] 贴吧搜索页无帖子 id，改用公开图片索引兜底');
    return asSourceFallback(await searchBaidu(`tieba ${keyword}`, page, opts), 'tieba');
  }
  const out = [];
  const postFailures = [];
  for (const id of ids.slice(0, 4)) {
    try {
      const one = await httpGet(`https://tieba.baidu.com/p/${id}`, {
        headers: { Referer: 'https://tieba.baidu.com/' },
        timeout: 10000,
        retries: 0,
      });
      const pageUrl = `https://tieba.baidu.com/p/${id}`;
      for (const u of extractTiebaImages(one.toString('utf8'))) {
        out.push({
          url: u,
          pageUrl,
          // 贴吧楼中图常被压成 thumb：地址像缩略图时按帖子页再解析一次最大的那张
          needDetail: looksLikeThumb(u) ? true : undefined,
          referer: pageUrl,
          source: 'tieba',
        });
      }
    } catch (err) {
      const message = `帖子 ${id} 读取失败（${err?.message || err}）`;
      console.warn(`[crawler] 贴吧 ${message}`);
      postFailures.push({ id, message });
    }
  }
  const results = sanitizeResults(out, { sources: Object.keys(SOURCES) });
  // 只 console.warn 用户永远看不到：把单帖失败挂到结果上，让采集任务日志能列出来
  results.postFailures = postFailures;
  return results;
}

export const SOURCES = {
  bing: { key: 'bing', label: '必应图片', search: searchBing },
  baidu: { key: 'baidu', label: '百度图片', search: searchBaidu },
  sogou: { key: 'sogou', label: '搜狗图片', search: searchSogou },
  image360: { key: 'image360', label: '360 图片', search: searchImage360 },
  duitang: { key: 'duitang', label: '堆糖', search: searchDuitang },
  weibo: {
    key: 'weibo',
    label: '微博图片',
    hint: '未登录也会自动用访客身份采集公开结果；填登录 Cookie 可提高翻页稳定性',
    needsCookie: false,
    search: searchWeibo,
  },
  wallhaven: {
    key: 'wallhaven',
    label: 'Wallhaven',
    hint: '直连不可用时自动使用公开壁纸索引兜底',
    search: searchWallhaven,
  },
  commons: {
    key: 'commons',
    label: 'Wikimedia Commons',
    hint: '直连不可用时自动使用公开图片索引兜底',
    search: searchCommons,
  },
  douban: {
    key: 'douban',
    label: '豆瓣',
    hint: '走豆瓣移动端图片搜索接口；遇到安全验证时稍后重试',
    search: searchDouban,
  },
  tieba: {
    key: 'tieba',
    label: '百度贴吧',
    hint: '直连被风控时自动使用公开贴吧图片索引兜底',
    search: searchTieba,
  },
};

/* --------------------------------- 任务引擎 -------------------------------- */

let job = null;

function makeJob(config, dbJobId = 0) {
  return {
    id: Date.now(),
    dbJobId,
    /** 任务启动时的库代数：切库后 jobs 表已换成新库的，旧任务不许再往里写 */
    generation: getLibraryGeneration(),
    running: true,
    stopRequested: false,
    startedAt: new Date().toISOString(),
    endedAt: null,
    phase: 'running',
    keywords: config.keywords,
    sources: config.sources,
    pages: config.pages,
    current: null, // { keyword, source, page }
    search: { total: config.keywords.length * config.sources.length * config.pages, done: 0, failed: 0 },
    download: { queued: 0, done: 0, active: 0, saved: 0, failed: 0, ingesting: 0 },
    stats: {
      candidates: 0,
      newCandidates: 0,
      downloaded: 0,
      saved: 0,
      failed: 0,
      skipped: 0,
      /** 向量查重没生效的张数（模型异常时如实上报，不静默降级成「只查了 pHash」） */
      clipCheckFailed: 0,
      /** 第一条失败原因，随统计下发到前端，避免用户只看到一个数字 */
      clipCheckError: '',
      /** 下载失败按原因分组：{ dead: 180, timeout: 12, ... }，前端失败明细按此折叠 */
      failedByReason: {},
      /** 已知死链跳过数（上一轮判死、不再重试的 URL） */
      deadSkipped: 0,
      /** 主地址已判死、但备用副本还活着，改走备用地址的条数 */
      deadPrimarySwitched: 0,
      /** 列表页只给小图、从详情页取到更大原图的张数 */
      detailUpgraded: 0,
      /** 去掉地址里的尺寸限制、取到同图更大版本的张数 */
      upscaled: 0,
      /** 备用地址救回数 */
      fallbackUsed: 0,
      /** 列表里已知分辨率不达标、未下载就跳过的候选数（搜狗等缩略图源） */
      smallRejected: 0,
      dropped: { lowres: 0, small: 0, format: 0, duplicate: 0, oversize: 0, aiFilter: 0 },
    },
    failures: [],
    failureCount: 0,
    logs: [],
    logSeq: 0,
  };
}

function log(jobRef, level, message) {
  jobRef.logs.push({ id: ++jobRef.logSeq, t: Date.now(), level, message });
  if (jobRef.logs.length > 600) jobRef.logs.splice(0, jobRef.logs.length - 600);
  // 顺带把进度刷进任务表（内部节流 400ms，不会因为每条日志都写盘）
  // 切库后 jobs 表属于新库，旧任务同 id 的行可能撞上，进度写进去就是脏数据
  if (jobRef.dbJobId && jobRef.generation === getLibraryGeneration()) {
    // 「只重采失败项」没有搜索阶段（search.total = 0），进度要看下载队列，
    // 否则 pct 会由 done / 1 直接冲到 99（进度条骗人）
    const hasSearch = jobRef.search.total > 0;
    const total = hasSearch ? jobRef.search.total : Math.max(1, jobRef.download.queued);
    const doneCount = hasSearch ? jobRef.search.done : jobRef.download.done;
    const pct = Math.min(99, Math.round((doneCount / total) * 100));
    jobProgress(jobRef.dbJobId, {
      progress: pct,
      message: String(message).slice(0, 300),
      done: doneCount,
      total,
      failed: jobRef.failureCount,
    });
  }
}

function addFailure(jobRef, entry) {
  jobRef.failureCount++;
  jobRef.failures.push({ id: jobRef.failureCount, t: Date.now(), ...entry });
  // 上限 2000：失败清单不只是给前端看的，还是「只重采失败项」的数据源。
  // 300 条时一次 404 风暴就把前面的可重试项挤掉了，重采按钮等于空跑。
  if (jobRef.failures.length > 2000) jobRef.failures.splice(0, jobRef.failures.length - 2000);
}

export function getJob() {
  return job;
}

export function getJobStatus() {
  if (!job) {
    return {
      running: false,
      phase: 'idle',
      keywords: [],
      sources: [],
      pages: 0,
      current: null,
      search: { total: 0, done: 0, failed: 0 },
      download: { queued: 0, done: 0, active: 0, saved: 0, failed: 0, ingesting: 0 },
      stats: null,
      failures: [],
      failureCount: 0,
      failureSummary: crawlFailureSummary(),
      logs: [],
    };
  }
  return {
    id: job.id,
    running: job.running,
    phase: job.phase,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    keywords: job.keywords,
    sources: job.sources,
    pages: job.pages,
    current: job.current,
    search: job.search,
    download: job.download,
    stats: job.stats,
    failures: job.failures.slice(-200),
    failureCount: job.failureCount,
    /** 可重试条数 + 原因分布：前端据此显示「重采失败」是否可用、以及为什么不可用 */
    failureSummary: crawlFailureSummary(),
    logs: job.logs.slice(-300),
  };
}

export function stopCrawl() {
  if (job && job.running) {
    job.stopRequested = true;
    try {
      jobAbort?.abort(new Error('用户停止采集'));
    } catch (err) {
      console.warn('[crawl] 中止在途请求失败：', err?.message || err);
    }
    log(job, 'warn', '收到停止指令：已中止在途请求，停止搜索与排队');
  }
  return !!job;
}

export function startCrawl(config) {
  if (job && job.running) return { ok: false, message: '已有采集任务正在运行' };
  const settings = getSettings();
  const keywords = (config.keywords || []).filter(Boolean);
  if (!keywords.length) return { ok: false, message: '请至少选择一个关键词' };
  const sources = (config.sources || []).filter((s) => SOURCES[s]);
  if (!sources.length) return { ok: false, message: '请至少选择一个采集源' };
  const pages = Math.max(1, Math.min(CRAWL_LIMITS.MAX_PAGES, Number(config.pages || settings.pagesPerKeyword)));

  // 落表：采集是最长的任务（可达几十分钟），以前进程一退就什么线索都没有，
  // 现在历史里能看到参数与进度，中断后可以「重试」用同样的参数继续（增量查重保证不重复下载）
  const dbJobId = createJob({
    kind: 'crawl',
    title: `采集 ${keywords.length} 词 × ${sources.length} 源 × ${pages} 页`,
    payload: { keywords, sources, pages },
    total: keywords.length * sources.length * pages,
  });

  job = makeJob({ keywords, sources, pages }, dbJobId);
  const jobRef = job;
  jobAbort = new AbortController(); // 新任务新的取消信号（上一个已被 abort 的不能复用）
  log(
    jobRef,
    'info',
    `开始采集：${keywords.length} 个关键词 × ${sources.length} 个来源 × ${pages} 页（边搜边下载）`
  );

  runJob(jobRef, settings).catch((err) => {
    const message = String(err?.message || err);
    log(jobRef, 'error', `任务异常：${message}`);
    // 异常也必须走统一收尾：否则死链表与失败清单不落盘，任务在历史里永远停在 running
    try {
      finish(jobRef, '采集异常中止', { status: 'failed', error: message });
    } catch (err2) {
      console.error('[crawl] 收尾失败：', err2?.message || err2);
      jobRef.running = false;
      jobRef.endedAt = new Date().toISOString();
    }
  });

  return { ok: true, jobId: job.id };
}

async function runJob(jobRef, settings) {
  // 采集是跨 await 的长任务：中途切库后下载到的图会写进新库，记下代数以便中止
  const generation = getLibraryGeneration();
  const existingUrls = new Set(
    db
      .prepare('SELECT source_url FROM images')
      .all()
      .map((r) => r.source_url)
      .filter(Boolean)
  );
  const libraryCount = db.prepare('SELECT COUNT(*) AS c FROM images').get().c;
  log(jobRef, 'info', `图库已有 ${libraryCount} 张图片，已采集过的链接自动跳过（增量采集）`);
  const deadCount = deadLinkCount();
  if (deadCount > 0) {
    // 说清楚「为什么候选变少了」：不解释的话用户会以为采集漏了
    log(jobRef, 'info', `已知失效直链 ${deadCount} 条（404/410 等），命中时直接跳过，不再重复请求`);
  }

  const queue = [];
  const seen = new Set();
  let searchDone = false;
  let cursor = 0;
  const concurrency = Math.max(1, Math.min(CRAWL_LIMITS.MAX_CONCURRENCY, Number(settings.concurrency) || 5));
  // 下载与入库解耦：下载协程把 buffer 投进 ingestQueue，ingestLoop 攒批入库
  const ingestQueue = [];
  let ingestClosed = false;
  const ingestPromise = ingestLoop(jobRef, settings, generation, ingestQueue, () => ingestClosed);
  // 各采集源需要的凭据与过滤条件（wallhaven API Key、微博 Cookie、最低分辨率、单张大小上限）
  const searchOpts = {
    wallhavenApiKey: settings.wallhavenApiKey || '',
    weiboCookie: settings.weiboCookie || '',
    weiboUserAgent: settings.weiboUserAgent || '',
    minResolution: Number(settings.minResolution) || 0,
    maxFileSize: Number(settings.maxFileSize) || 0,
  };

  // 下载 worker：与搜索并行，候选一出现就开始下载
  async function downloadWorker() {
    for (;;) {
      if (jobRef.stopRequested || generation !== getLibraryGeneration()) return;
      if (cursor >= queue.length) {
        if (searchDone || jobRef.stopRequested) return;
        await sleep(150);
        continue;
      }
      const item = queue[cursor++];
      jobRef.download.active++;
      try {
        await downloadOne(jobRef, item, settings, ingestQueue);
      } finally {
        jobRef.download.active--;
      }
    }
  }

  const workers = Promise.all(Array.from({ length: concurrency }, () => downloadWorker()));

  /**
   * 采集源连续失败熔断：被墙 / 需要登录 / 站点改版时，同一个源会对每个关键词×页
   * 各失败一次（截图里的「大面积报错」多是这样来的）。连续 3 次失败后本任务不再请求它，
   * 只留一条 warning 说明原因；下一个源继续跑。
   */
  const SOURCE_FAIL_LIMIT = 3;
  const sourceFailStreak = new Map();
  const disabledSources = new Set();

  // 搜索循环
  outer: for (const keyword of jobRef.keywords) {
    for (const sourceKey of jobRef.sources) {
      if (disabledSources.has(sourceKey)) continue;
      for (let page = 0; page < jobRef.pages; page++) {
        if (jobRef.stopRequested) break outer;
        if (generation !== getLibraryGeneration()) {
          jobRef.stopRequested = true;
          log(jobRef, 'warn', '已切换资源库：采集中止（避免下载结果写进别的库）');
          break outer;
        }
        const source = SOURCES[sourceKey];
        jobRef.current = { keyword, source: source.label, page: page + 1 };
        try {
          const searchOne = () => source.search(keyword, page, searchOpts);
          let items = await searchOne();
          if (!items.length) {
            await sleep(1200); // 可能被反爬返回空页，重试一次
            items = await searchOne();
          }
          // 这一页的「请求」本身没抛错（哪怕是空结果）就重置该源的失败计数
          sourceFailStreak.set(sourceKey, 0);
          // 被 schema 校验剔除的结果要留痕，不能静默消失（站点改版时这就是线索）
          const rejected = Array.isArray(items.rejected) ? items.rejected : [];
          if (rejected.length) {
            for (const r of rejected.slice(0, 10)) {
              addFailure(jobRef, {
                source: source.label,
                keyword,
                url: r.url || '',
                reason: '结果字段校验未通过',
                message: r.reason,
                // 字段本身不合法：重采同一个地址必然还是同一份脏数据
                retryable: false,
              });
            }
            jobRef.stats.rejected = (jobRef.stats.rejected || 0) + rejected.length;
          }
          /**
           * 只有占位缩略图的候选（百度新版接口的常态）：不下白下。
           * 单独计数并在日志里说清原因，否则用户只会看到「候选 30 张、已保存 0 张」。
           */
          const thumbRejected = Number(items.thumbRejected) || 0;
          if (thumbRejected) {
            jobRef.stats.thumbRejected = (jobRef.stats.thumbRejected || 0) + thumbRejected;
            log(
              jobRef,
              'info',
              `[${source.label}] "${keyword}" 第 ${page + 1} 页有 ${thumbRejected} 条只有 300×300 占位图（该源已不给原图直链），已跳过`
            );
          }
          // 列表里已知尺寸就不达标：下载下来也会被分辨率门槛丢弃，直接不排队（搜狗等缩略图源）
          const smallRejected = Number(items.smallRejected) || 0;
          if (smallRejected) {
            jobRef.stats.smallRejected = (jobRef.stats.smallRejected || 0) + smallRejected;
            log(
              jobRef,
              'info',
              `[${source.label}] "${keyword}" 第 ${page + 1} 页有 ${smallRejected} 条已知小于 ${settings.minResolution}px，已跳过（未下载）`
            );
          }
          const postFailures = Array.isArray(items.postFailures) ? items.postFailures : [];
          for (const f of postFailures.slice(0, 4)) {
            addFailure(jobRef, {
              source: source.label,
              keyword,
              url: `https://tieba.baidu.com/p/${f.id}`,
              reason: '贴吧帖子读取失败',
              message: f.message,
              // 这是网页地址，不是图片：重采会把它当图片下载，必然再失败一次
              retryable: false,
            });
          }
          // 候选 0 张不等于失败：多数是「该源没有这个关键词的图」或「已经翻到最后一页」。
          // 以前每页都记一条失败 + 黄色警告，一次任务能刷出几十条，真正的问题反而被淹没。
          // 现在停掉该关键词的后续翻页（后面只会继续空），只留一条 info。
          if (!items.length) {
            jobRef.search.done++;
            jobRef.stats.emptyPages = (jobRef.stats.emptyPages || 0) + 1;
            log(
              jobRef,
              'info',
              `[${source.label}] "${keyword}" 第 ${page + 1} 页无候选（${emptyResultHint(sourceKey, keyword)}），该关键词不再翻页`
            );
            break;
          }
          jobRef.search.done++;
          let fresh = 0;
          let dead = 0;
          let deadPrimary = 0;
          for (const item of items) {
            /**
             * 入队决策见 lib/crawl-candidate.js：
             * 已采过（主地址或备用副本）跳过；主地址判死但备用还活着就改走备用；
             * 主地址和全部备用都判死才算死链。
             */
            const plan = planCandidate(item, {
              isKnownUrl: (u) => seen.has(u) || existingUrls.has(u),
              isDead: isDeadLink,
            });
            if (plan.action === 'skip') continue;
            seen.add(item.url);
            if (plan.action === 'dead') {
              dead++;
              continue;
            }
            if (plan.switched) deadPrimary++;
            fresh++;
            queue.push({ ...item, keyword });
            jobRef.download.queued = queue.length;
          }
          jobRef.stats.candidates += items.length;
          jobRef.stats.newCandidates += fresh;
          jobRef.stats.deadSkipped += dead;
          jobRef.stats.deadPrimarySwitched = (jobRef.stats.deadPrimarySwitched || 0) + deadPrimary;
          log(
            jobRef,
            'info',
            `[${source.label}] "${keyword}" 第 ${page + 1} 页：候选 ${items.length} 张，新增 ${fresh} 张${
              dead ? `，跳过已知死链 ${dead} 条` : ''
            }${deadPrimary ? `，主地址失效改走备用 ${deadPrimary} 条` : ''}，校验剔除 ${rejected.length} 条（下载队列 ${queue.length}）`
          );
        } catch (err) {
          jobRef.search.done++;
          jobRef.search.failed++;
          const streak = (sourceFailStreak.get(sourceKey) || 0) + 1;
          sourceFailStreak.set(sourceKey, streak);
          addFailure(jobRef, {
            source: source.label,
            keyword,
            url: '',
            reason: `搜索失败（${source.label} 第 ${page + 1} 页）`,
            message: err.message,
          });
          log(jobRef, 'error', `[${source.label}] "${keyword}" 第 ${page + 1} 页抓取失败：${err.message}`);
          if (streak >= SOURCE_FAIL_LIMIT && !disabledSources.has(sourceKey)) {
            disabledSources.add(sourceKey);
            log(
              jobRef,
              'warn',
              `[${source.label}] 连续 ${streak} 次请求失败，本次任务跳过该源剩余请求（检查网络 / 凭据后可重新采集）`
            );
            break; // 结束该源的翻页，继续下一个源
          }
        }
        // 微博对短时间内的连续翻页很敏感（ok=-100）：单独放慢，其他源保持原节奏
        await sleep(sourceKey === 'weibo' ? 1500 + Math.random() * 1000 : 300 + Math.random() * 500);
      }
    }
  }

  searchDone = true;
  await workers;
  ingestClosed = true; // 下载全部结束：等入库队列清空后再宣告完成
  await ingestPromise;
  finish(jobRef, jobRef.stopRequested ? '已手动停止' : '采集完成');
}

/** 失败原因短标签（汇总日志用） */
const FAIL_SHORT = {
  dead: '地址失效',
  denied: '源站拒绝',
  gone: '连不上',
  timeout: '超时',
  server: '源站故障',
  notImage: '不是图片',
  oversized: '超过大小上限',
  other: '其它',
};

/**
 * 前 32 字节判断是不是真的图片。
 * 搜索源经常「200 + 一张 HTML 错误页」：不看内容的话这些会被当下载成功，
 * 解码失败后在入库阶段再失败一次，日志更难懂，还会白占下载并发。
 */
function looksLikeImage(buf) {
  if (!buf || buf.length < 12) return false;
  const b = buf;
  // JPEG
  if (b[0] === 0xff && b[1] === 0xd8) return true;
  // PNG
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true;
  // GIF
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return true;
  // RIFF/WebP
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b.toString('latin1', 8, 12) === 'WEBP') return true;
  // BMP
  if (b[0] === 0x42 && b[1] === 0x4d) return true;
  // TIFF
  if ((b[0] === 0x49 && b[1] === 0x49) || (b[0] === 0x4d && b[1] === 0x4d)) return true;
  // ICO
  if (b[0] === 0x00 && b[1] === 0x00 && (b[2] === 0x01 || b[2] === 0x02) && b[3] === 0x00) return true;
  // ISO BMFF（AVIF / HEIC / HEIF）：....ftyp
  if (b.toString('latin1', 4, 8) === 'ftyp') return true;
  // SVG
  const head = b.toString('utf8', 0, Math.min(256, b.length)).trimStart().slice(0, 64);
  if (/^<\?xml|^<svg/i.test(head)) return true;
  return false;
}

/**
 * 下载失败统一出口：分类 → 合计 → 记死链 → 写失败清单 → 低频汇总日志。
 * 以前每张失败都打一行 error 日志，一屏 275 行红字既没信息量又盖住真正的错误；
 * 现在明细进失败清单（前端可筛选），日志每 25 条汇总一次。
 */
function noteDownloadFailure(jobRef, item, err) {
  jobRef.download.done++;
  jobRef.download.failed++;
  jobRef.stats.failed++;
  const cls = classifyDownloadError(err);
  jobRef.stats.failedByReason[cls.key] = (jobRef.stats.failedByReason[cls.key] || 0) + 1;
  /**
   * 记「实际失败的那个地址」：一条候选会依次试详情页大图 / 去尺寸变体 / 备用副本，
   * 以前一律记 item.url，备用地址 404 也会把主地址拉黑 30 天。
   */
  const targetUrl = String(/** @type {any} */ (err)?.targetUrl || item.url || '');
  if (cls.key === 'dead' && targetUrl) rememberDeadLink(targetUrl);
  addFailure(jobRef, {
    source: SOURCES[item.source]?.label || item.source,
    /** 采集源 key（重采时用它还原成同一个源，别把中文 label 当 key 用） */
    sourceKey: item.source,
    keyword: item.keyword,
    url: targetUrl,
    reason: cls.label,
    reasonKey: cls.key,
    retryable: cls.retryable,
    /** 重采时要复用原来的防盗链头，否则本来能下的图会被 403 */
    referer: item.referer || '',
    message: err?.message || String(err),
  });
  jobRef.failLogPending = (jobRef.failLogPending || 0) + 1;
  if (jobRef.failLogPending >= 25) {
    jobRef.failLogPending = 0;
    const parts = Object.entries(jobRef.stats.failedByReason)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([k, v]) => `${FAIL_SHORT[k] || k} ${v}`);
    log(
      jobRef,
      'warn',
      `× 下载失败累计 ${jobRef.stats.failed} 条（${parts.join(' · ')}），最近：${cls.label} · ${String(item.url).slice(0, 56)}`
    );
  }
}

/**
 * 详情页解析结果缓存：同一条结果可能被不同关键词重复索引，同一个页面不抓第二次。
 * 10 分钟够用（采集任务本身也就跑几分钟），上限 200 条防内存膨胀。
 */
const detailCache = new Map();
const DETAIL_TTL_MS = 10 * 60_000;
const DETAIL_CACHE_MAX = 200;

/**
 * 打开详情页，找页面里「能拿到的最大的那张图」。
 * 失败一律返回 null —— 它只是「多一次机会」，不该让整条候选变失败。
 *
 * 预算只在「真的发请求」时扣：同一个页面被多张图引用（画廊页很常见）时，
 * 后面的直接吃缓存，不占额度。
 */
async function resolveFromDetailPage(jobRef, pageUrl, item) {
  const hit = detailCache.get(pageUrl);
  if (hit && Date.now() - hit.at < DETAIL_TTL_MS) return hit.best;
  if ((jobRef.detailFetches || 0) >= CRAWL_LIMITS.DETAIL_FETCH_BUDGET) return null;
  jobRef.detailFetches = (jobRef.detailFetches || 0) + 1;
  const buf = await httpGet(pageUrl, {
    timeout: 12000,
    retries: 1,
    maxBytes: CRAWL_LIMITS.DETAIL_MAX_BYTES,
    headers: {
      Referer: item.referer || '',
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
    },
  });
  const best = pickBestImage(buf.toString('utf8'), pageUrl);
  detailCache.set(pageUrl, { at: Date.now(), best });
  if (detailCache.size > DETAIL_CACHE_MAX) {
    const oldest = detailCache.keys().next().value;
    if (oldest !== undefined) detailCache.delete(oldest);
  }
  return best;
}

/**
 * 详情页解析出的地址是不是真的比列表页给的大。
 * 两边都有尺寸线索时按「长边」比；任一边估不出来就信任详情页（它本来就是原图页）。
 * @param {{ url: string, estimatedLong?: number }} best
 * @param {string} listUrl
 */
function isImageUpgrade(best, listUrl) {
  const detailLong = Number(best?.estimatedLong) || 0;
  if (!detailLong) return true;
  const listLong = estimateLongSide(listUrl);
  if (!listLong) return true;
  return detailLong >= listLong;
}

/**
 * 「地址换了」的三类情况：详情页升级 / 去掉尺寸限制 / 主地址失效换备用副本。
 * 明细只打前 3 条，之后每 25 条汇总一次 —— 以前每张图一行 info，
 * 一屏几十行「原地址不可用」把真正的错误全盖住了，也让人误以为采集一直在失败。
 */
const SOURCE_SWITCH = {
  detail: {
    stat: 'detailUpgraded',
    head: '列表页只有小图，已从详情页取到原图',
    summary: '已从详情页取到原图',
  },
  clearer: {
    stat: 'upscaled',
    head: '已去掉地址里的尺寸限制，取到同图的更大版本',
    summary: '已去掉尺寸限制取到大图',
  },
  fallback: {
    stat: 'fallbackUsed',
    head: '主地址不可用，已改用搜索引擎的备用副本',
    summary: '主地址不可用，已改用备用副本',
  },
};

/**
 * @param {any} jobRef
 * @param {'detail'|'clearer'|'fallback'} kind
 * @param {any} item
 * @param {string} usedUrl
 */
function noteSourceSwitch(jobRef, kind, item, usedUrl) {
  const spec = SOURCE_SWITCH[kind];
  const n = (jobRef.stats[spec.stat] = (jobRef.stats[spec.stat] || 0) + 1);
  if (n <= 3) {
    log(jobRef, 'info', `· ${spec.head}（${SOURCES[item.source]?.label || item.source}）：${usedUrl.slice(0, 64)}`);
    return;
  }
  const pendingKey = `${kind}LogPending`;
  jobRef[pendingKey] = (jobRef[pendingKey] || 0) + 1;
  if (jobRef[pendingKey] >= 25) {
    jobRef[pendingKey] = 0;
    log(jobRef, 'info', `· ${spec.summary} ${n} 张，最近：${usedUrl.slice(0, 64)}`);
  }
}

/**
 * 下载单个候选并投递到批量入库队列。
 * 下载与入库解耦：下载协程只管网络 IO（拿到 buffer 就走），入库由 ingestLoop
 * 攒批交给 bulkIngestBuffers（worker 池派生 + 批量事务），主线程不再逐张解码。
 */
async function downloadOne(jobRef, item, settings, ingestQueue) {
  try {
    const maxBytes = Number(settings.maxFileSize) * 1024 * 1024;
    const slowSource = SLOW_DOWNLOAD_SOURCES.has(item.source);
    const base = {
      timeout: slowSource ? 45000 : CRAWL_LIMITS.DOWNLOAD_TIMEOUT,
      retries: slowSource ? 0 : 1,
      maxBytes: maxBytes + 1024 * 1024,
      withMeta: true,
    };
    /**
     * 主地址 + 备用地址依次尝试。
     * 原站删图、防盗链、CDN 换域名都很常见，而搜索索引里往往还留着一份
     * 仍可用的副本（必应的 turl、搜狗的 thumbUrl、360 的 thumb）。
     * 以前只有主地址一个机会，404 就直接算失败 —— 那是「放弃」不是「修复」。
     */
    /**
     * 候选链（从清晰到模糊）：
     * 1) 详情页里找到的正图（列表页只给缩略图时，用户要求「点进去拿最大的图」）
     * 2) 去掉尺寸限制后的同图地址（搜狐 w_640 / 微博 orj1080 / 花瓣 _fw658 …）
     * 3) 列表页给的地址
     * 4) 搜索引擎托管的备用副本
     */
    const chain = [];
    let detailUrl = '';
    /**
     * 兜底判断：即使某个源没显式标 needDetail，只要「有详情页」且「地址一看就是缩略图」，
     * 也点进去找一次最大图。各站点判断口径不一致时，这里是最后一道统一网。
     */
    const wantsDetail =
      !!item.pageUrl &&
      (item.needDetail ||
        looksLikeThumb(item.url, { minLongSide: Number(settings.minResolution) || 0 }));
    if (wantsDetail) {
      try {
        // 预算由 resolveFromDetailPage 内部扣（缓存命中的不扣）
        const best = await resolveFromDetailPage(jobRef, item.pageUrl, item);
        // 详情页挑出来的必须真的不比列表页小，否则等于「点进去拿了个更糊的」
        if (best?.url && best.url !== item.url && isImageUpgrade(best, item.url)) {
          detailUrl = best.url;
          chain.push(best.url);
        }
      } catch {
        // 详情页打不开 / 解析不出大图：不影响主流程，继续用列表页地址
      }
    }
    const clearer = clearerVariants(item.url);
    chain.push(...clearer);
    chain.push(item.url);
    if (Array.isArray(item.alts)) chain.push(...item.alts);
    const targets = chain.filter((u, i, arr) => u && arr.indexOf(u) === i);
    let got = null;
    let lastErr = null;
    let usedUrl = item.url;
    /** 最后真正尝试过的地址：失败要按它记账，不能一律记列表页地址（会误拉黑主地址） */
    let lastTarget = item.url;
    /** 真正发出过请求的候选数：全是已知死链时不算这一轮的失败 */
    let attempted = 0;
    for (const target of targets) {
      if (isDeadLink(target)) continue;
      attempted += 1;
      lastTarget = target;
      let r;
      try {
        r = await fetchImage(target, item.referer, base);
      } catch (err) {
        lastErr = err;
        continue;
      }
      // 200 + HTML 错误页：不是图片就换下一个备用地址，别把解码错误丢给入库
      if (!/^image\//i.test(r.contentType) && !looksLikeImage(r.buffer)) {
        /** @type {any} */
        const err = new Error(`返回的不是图片（${r.contentType || '未知类型'}）`);
        err.nonImage = true;
        lastErr = err;
        continue;
      }
      got = r;
      usedUrl = target;
      break;
    }
    if (!got) {
      /**
       * 整条链都是已知死链（本轮别的协程刚判死）：直接跳过，
       * 计入 done 让队列走完，但不记失败 —— 它不是这一轮新出现的错误。
       */
      if (!attempted) {
        jobRef.download.done++;
        jobRef.stats.deadSkipped++;
        return;
      }
      // lastErr 可能是字符串（第三方库/内部 throw 字符串）：挂属性会直接抛 TypeError
      const err =
        lastErr && typeof lastErr === 'object'
          ? /** @type {any} */ (lastErr)
          : new Error(String(lastErr || '所有候选地址都不可用'));
      err.targetUrl = lastTarget;
      throw err;
    }
    if (usedUrl !== item.url) {
      /**
       * 三种「地址和列表页不一样」要分开说，否则日志里全是
       * 「原地址不可用，已改用备用地址」—— 其实大部分是主动去掉尺寸限制拿到了更大的图。
       */
      if (usedUrl === detailUrl) noteSourceSwitch(jobRef, 'detail', item, usedUrl);
      else if (clearer.includes(usedUrl)) noteSourceSwitch(jobRef, 'clearer', item, usedUrl);
      else noteSourceSwitch(jobRef, 'fallback', item, usedUrl);
    }
    const { buffer } = got;
    jobRef.download.done++;
    jobRef.stats.downloaded++;
    ingestQueue.push({ item, buffer, usedUrl });
    // 已下载但还没入库：前端用它解释「已下载 305，已保存却只有 45」的差值
    jobRef.download.ingesting++;
  } catch (err) {
    // 用户点了停止：在途请求是被我们 abort 掉的，不是源站失败，不该记进失败清单
    if (jobRef.stopRequested) return;
    noteDownloadFailure(jobRef, item, err);
  }
}

const DROP_LABELS = {
  [KEEP_REASONS.tooSmall]: '分辨率不足',
  [KEEP_REASONS.tooLight]: '文件过小',
  [KEEP_REASONS.badFormat]: '格式不支持',
  [KEEP_REASONS.duplicate]: '重复图片',
  [KEEP_REASONS.tooLarge]: '文件过大',
  [KEEP_REASONS.failed]: '处理失败',
  [KEEP_REASONS.aiFilter]: '知识库判定低分',
};

/** 批量入库的逐条结果回调：把统计与日志更新到任务上（口径与旧逐条 ingest 完全一致） */
function applyIngestResult(jobRef, item, result) {
  if (jobRef.download.ingesting > 0) jobRef.download.ingesting--;
  if (result.ok) {
    jobRef.download.saved++;
    jobRef.stats.saved++;
    // 采集入库发生在后台协程里，没有 HTTP 写操作可依赖，得主动通知前端刷新列表
    liveBus.emit('library-changed', { added: 1 });
    if (jobRef.stats.saved % 10 === 1 || jobRef.stats.saved <= 3) {
      log(
        jobRef,
        'success',
        `✓ 已保存 ${jobRef.stats.saved} 张（队列 ${jobRef.download.queued - jobRef.download.done}）最新：${result.image.width}×${result.image.height} · ${item.source} · ${item.keyword}`
      );
    }
  } else {
    const reason = DROP_LABELS[result.reason] || result.reason;
    jobRef.stats.dropped[result.reason] = (jobRef.stats.dropped[result.reason] || 0) + 1;
    /**
     * 低质丢弃是「质量门槛正常工作」，不是错误，级别用 info；而且不能每张一行 ——
     * 用户截图里就是一屏几十行「× 丢弃（分辨率不足）」，把真正的失败原因全盖住了。
     * 现在每 25 条汇总一次，明细仍在「失败明细」里可查。
     */
    jobRef.dropLogPending = (jobRef.dropLogPending || 0) + 1;
    if (jobRef.dropLogPending >= 25) {
      jobRef.dropLogPending = 0;
      const total = Object.values(jobRef.stats.dropped).reduce((a, b) => a + b, 0);
      const parts = Object.entries(jobRef.stats.dropped)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([k, v]) => `${DROP_LABELS[k] || k} ${v}`);
      log(jobRef, 'info', `· 已跳过低质 ${total} 张（${parts.join(' · ')}），最近：${reason} · ${item.url.slice(0, 56)}`);
    }
  }
}

/**
 * 入库消费协程：攒批（BATCH 条）交给 bulkIngestBuffers。
 * 下载协程与消费协程共享队列；下载侧结束（closed）且队列清空后退出。
 */
const INGEST_BATCH = CRAWL_LIMITS.INGEST_BATCH;

async function ingestLoop(jobRef, settings, generation, ingestQueue, isClosed) {
  let stopNoticed = false;
  for (;;) {
    // 切库必须丢弃：这些 buffer 属于上一个库，写进去会串库
    if (generation !== getLibraryGeneration()) {
      ingestQueue.length = 0;
      jobRef.download.ingesting = 0;
      return;
    }
    /**
     * 用户停止后不再等新下载，但已经下载到内存里的 buffer 要继续入库。
     * 以前这里直接清空队列：一次中断能丢掉几十张已下完的图，「已下载 796、已保存 88」
     * 之间的差值有一部分就是这么凭空消失的，下次续采还得重下一遍。
     */
    if (jobRef.stopRequested && !stopNoticed) {
      stopNoticed = true;
      if (ingestQueue.length) {
        log(jobRef, 'info', `已停止下载，正在把已下载的 ${ingestQueue.length} 张入库（不再发新请求）`);
      }
    }
    if (!ingestQueue.length) {
      if (isClosed()) return;
      await sleep(120);
      continue;
    }
    const batch = ingestQueue.splice(0, INGEST_BATCH);
    const items = batch.map((e) => ({
      buffer: e.buffer,
      source: e.item.source,
      keyword: e.item.keyword,
      // 用了备用地址就记实际下载的那条，出处才对得上（以后回看知道是哪份副本）
      sourceUrl: e.usedUrl || e.item.url,
      title: e.item.keyword,
    }));
    try {
      const r = await bulkIngestBuffers(items, {
        libGeneration: generation,
        // 采集（网络爬取）默认进收件箱：先收后整理；文件夹扫描/本地导入不走这里
        inbox: settings.inboxOnCapture !== false,
        onEach: (i, r2) => applyIngestResult(jobRef, batch[i].item, r2),
      });
      // 向量查重没跑成时不能假装查过：计数进统计，并在日志里明说一次
      if (r?.clipCheckFailed) {
        if (!jobRef.stats.clipCheckFailed) {
          log(jobRef, 'warn', `向量查重有 ${r.clipCheckFailed} 张未生效（${r.clipCheckError || '模型不可用'}），仅按 pHash 查重`);
        }
        jobRef.stats.clipCheckFailed += r.clipCheckFailed;
        if (!jobRef.stats.clipCheckError && r.clipCheckError) {
          jobRef.stats.clipCheckError = String(r.clipCheckError).slice(0, 160);
        }
      }
    } catch (err) {
      // 批量整体异常：逐条按失败统计（与下载失败同一出口）
      for (const e of batch) {
        if (jobRef.download.ingesting > 0) jobRef.download.ingesting--;
        jobRef.download.failed++;
        jobRef.stats.failed++;
        addFailure(jobRef, {
          source: SOURCES[e.item.source]?.label || e.item.source,
          keyword: e.item.keyword,
          url: e.item.url,
          reason: '入库失败',
          message: err?.message || String(err),
        });
      }
      log(jobRef, 'error', `× 一批 ${batch.length} 张入库失败：${err?.message || err}`);
    }
  }
}

/**
 * @param {any} jobRef
 * @param {string} message
 * @param {{status?: 'done'|'failed'|'canceled', error?: string}} [opts]
 */
function finish(jobRef, message, opts = {}) {
  jobRef.running = false;
  jobRef.phase = 'done';
  jobRef.endedAt = new Date().toISOString();
  const s = jobRef.stats;
  /**
   * 采集结束先给一份能逐项对账的总结：搜索 / 候选 / 下载 / 入库各多少，
   * 跳过按原因拆开。以前只写「低质 N」，用户看不出重复、分辨率、评分各占多少。
   */
  const droppedTotal = Object.values(s.dropped).reduce((a, b) => a + b, 0);
  const downloadFailed = Object.values(s.failedByReason || {}).reduce((a, b) => a + b, 0);
  const ingestFailed = Math.max(0, jobRef.download.failed - downloadFailed);
  const seenSkipped = Math.max(0, s.candidates - s.newCandidates - (s.deadSkipped || 0));
  log(
    jobRef,
    'success',
    `${message}｜搜索 ${jobRef.search.done}/${jobRef.search.total} 页（失败 ${jobRef.search.failed}）· 候选 ${s.candidates}（新增 ${s.newCandidates}${
      seenSkipped ? ` · 已采过 ${seenSkipped}` : ''
    }）· 下载成功 ${s.downloaded} · 下载失败 ${downloadFailed} · 保存 ${s.saved} · 跳过 ${droppedTotal}（重复 ${s.dropped.duplicate} · 分辨率 ${s.dropped.lowres} · 文件过小 ${s.dropped.small} · 评分过低 ${s.dropped.aiFilter} · 格式 ${s.dropped.format} · 过大 ${s.dropped.oversize}）${
      ingestFailed ? ` · 入库失败 ${ingestFailed}` : ''
    }${s.deadSkipped ? ` · 跳过死链 ${s.deadSkipped}` : ''}${
      s.deadPrimarySwitched ? ` · 主地址失效改走备用 ${s.deadPrimarySwitched}` : ''
    }${s.detailUpgraded ? ` · 详情页取到更大原图 ${s.detailUpgraded}` : ''}${
      s.upscaled ? ` · 去尺寸取大图 ${s.upscaled}` : ''
    }${s.fallbackUsed ? ` · 备用地址救回 ${s.fallbackUsed}` : ''}${
      s.thumbRejected ? ` · 跳过仅占位图 ${s.thumbRejected}` : ''
    }${s.smallRejected ? ` · 预筛已知小图 ${s.smallRejected}` : ''}`
  );
  const retryable = s.failuresRetryable ?? countRetryable(jobRef);
  if (retryable > 0) {
    log(jobRef, 'info', `其中 ${retryable} 条属于可重试失败（超时 / 限流 / 源站故障），可点「只重采失败项」`);
  }
  /**
   * 以前只有「一张都没存下来」才算失败，存 1 张失败 500 张也显示成功。
   * 现在把「部分失败」如实标出来（status 仍是 done，避免前端把有图的任务当失败），
   * 结果里带 partial，历史与日志一起说明有多少没下来。
   */
  const nothingSaved = !jobRef.stopRequested && s.saved === 0 && s.failed > 0;
  const partial = !jobRef.stopRequested && !nothingSaved && s.failed > 0;
  if (partial) {
    log(jobRef, 'warn', `部分失败：成功 ${s.saved} 张，失败 ${s.failed} 张，可在「失败明细」里重采可重试项`);
  }
  const status = opts.status || (jobRef.stopRequested ? 'canceled' : nothingSaved ? 'failed' : 'done');
  // 切库后 jobs 表已换成新库的：同 id 的行是别的任务，绝不能往上写
  if (jobRef.dbJobId && jobRef.generation === getLibraryGeneration()) {
    finishJob(jobRef.dbJobId, {
      status,
      error: opts.error || (jobRef.stopRequested ? '用户停止' : ''),
      result: {
        saved: s.saved,
        failed: s.failed,
        duplicate: s.dropped.duplicate,
        candidates: s.candidates,
        retryable,
        partial,
      },
    });
  }
  // 死链表与失败清单都要落盘：前者防止下一轮重复撞 404，后者让「只重采失败项」在重启后仍可用
  flushDeadLinks();
  persistFailures(jobRef);
}

/* ---------------------------- 只重采失败项 ---------------------------- */

const FAILURE_FILE = path.join(DATA_DIR, 'crawl', 'last-failures.json');

/** 失败条目里能真正重试的那部分：有 URL、不是永久失效、不是已判死链 */
function countRetryable(jobRef) {
  const seen = new Set();
  let n = 0;
  for (const f of jobRef.failures) {
    if (!f.url || f.retryable === false || seen.has(f.url) || isDeadLink(f.url)) continue;
    seen.add(f.url);
    n++;
  }
  return n;
}

/** 把可重试的失败项写盘（最多 2000 条），供重采与重启后使用 */
function persistFailures(jobRef) {
  try {
    const seen = new Set();
    const list = [];
    for (const f of jobRef.failures) {
      if (!f.url || f.retryable === false || seen.has(f.url)) continue;
      seen.add(f.url);
      list.push({
        url: f.url,
        sourceKey: f.sourceKey || '',
        keyword: f.keyword || '',
        referer: f.referer || '',
        reason: f.reason || '',
        message: f.message || '',
        at: f.t || Date.now(),
      });
    }
    fs.mkdirSync(path.dirname(FAILURE_FILE), { recursive: true });
    fs.writeFileSync(FAILURE_FILE, JSON.stringify({ at: Date.now(), list: list.slice(-2000) }), 'utf8');
  } catch (err) {
    console.warn('[crawl] 失败清单落盘失败：', err instanceof Error ? err.message : err);
  }
}

function readPersistedFailures() {
  try {
    const parsed = JSON.parse(fs.readFileSync(FAILURE_FILE, 'utf8'));
    return Array.isArray(parsed?.list) ? parsed.list : [];
  } catch {
    return [];
  }
}

/**
 * 可重试失败项的快照（给设置页/采集页显示「可重采 N 条」用）。
 * 内存里当前任务优先，没有（重启过）就读盘。
 */
export function crawlFailureSummary() {
  const src = job?.failures?.length ? job.failures : readPersistedFailures();
  const byReason = {};
  const seen = new Set();
  let retryable = 0;
  for (const f of src) {
    const key = f.reasonKey || 'other';
    byReason[key] = (byReason[key] || 0) + 1;
    if (!f.url || f.retryable === false || seen.has(f.url) || isDeadLink(f.url)) continue;
    seen.add(f.url);
    retryable++;
  }
  return { total: src.length || 0, retryable, byReason };
}

/**
 * 只重采上一轮的失败项。
 *
 * 旧行为是「用原参数把整个任务重跑一遍」：几千张已经入库的图要再搜一遍、再查重一遍，
 * 用户点「重采失败」等来的却是整库重采，语义完全不对。
 * 这里只把失败清单里仍然可重试的 URL 重新下载入库，搜索阶段不再发生。
 */
export function startRetryFailed() {
  if (job && job.running) return { ok: false, message: '已有采集任务正在运行' };
  const src = job?.failures?.length ? job.failures : readPersistedFailures();
  const seen = new Set();
  const entries = [];
  let skippedDead = 0;
  for (const f of src) {
    const url = String(f.url || '');
    if (!url || f.retryable === false || seen.has(url)) continue;
    if (isDeadLink(url)) {
      skippedDead++;
      continue;
    }
    seen.add(url);
    entries.push({
      url,
      referer: String(f.referer || ''),
      source: SOURCES[f.sourceKey] ? f.sourceKey : 'other',
      keyword: String(f.keyword || ''),
    });
  }
  if (!entries.length) {
    return {
      ok: false,
      message: skippedDead
        ? `没有可重试的失败项：剩下的 ${skippedDead} 条都是已判定失效的地址（404/410），重复请求也不会成功`
        : '没有可重试的失败项（地址失效、源站拒绝、非图片内容都不会重试）',
    };
  }

  const settings = getSettings();
  const keywords = [...new Set(entries.map((e) => e.keyword).filter(Boolean))];
  const sources = [...new Set(entries.map((e) => e.source).filter(Boolean))];
  const dbJobId = createJob({
    kind: 'crawl',
    title: `重采失败项 ${entries.length} 条`,
    payload: { retryFailed: true, count: entries.length },
    total: entries.length,
  });
  job = makeJob({ keywords, sources, pages: 0 }, dbJobId);
  job.download.queued = entries.length;
  const jobRef = job;
  jobAbort = new AbortController();
  log(jobRef, 'info', `开始重采失败项：共 ${entries.length} 条（只下载这些地址，不再重新搜索关键词）`);

  runRetryJob(jobRef, settings, entries).catch((err) => {
    const message = String(err?.message || err);
    log(jobRef, 'error', `重采任务异常：${message}`);
    try {
      finish(jobRef, '重采异常中止', { status: 'failed', error: message });
    } catch (err2) {
      console.error('[crawl] 收尾失败：', err2?.message || err2);
      jobRef.running = false;
      jobRef.endedAt = new Date().toISOString();
    }
  });

  return { ok: true, jobId: job.id, count: entries.length };
}

async function runRetryJob(jobRef, settings, entries) {
  const generation = getLibraryGeneration();
  const ingestQueue = [];
  let ingestClosed = false;
  const ingestPromise = ingestLoop(jobRef, settings, generation, ingestQueue, () => ingestClosed);
  const concurrency = Math.max(1, Math.min(CRAWL_LIMITS.MAX_CONCURRENCY, Number(settings.concurrency) || 5));
  let cursor = 0;
  async function worker() {
    for (;;) {
      if (jobRef.stopRequested || generation !== getLibraryGeneration()) return;
      if (cursor >= entries.length) return;
      const item = entries[cursor++];
      jobRef.download.active++;
      try {
        await downloadOne(jobRef, item, settings, ingestQueue);
      } finally {
        jobRef.download.active--;
      }
      await sleep(120);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  ingestClosed = true;
  await ingestPromise;
  finish(jobRef, jobRef.stopRequested ? '已手动停止' : '失败项重采完成');
}

// 原 ingestUrls()（任意直链 → 图库）已删除：它唯一的调用方「初始素材」功能连同
// SEED_URLS 一起下线后就没有路由接它了，留着只会让人以为有这个能力。
