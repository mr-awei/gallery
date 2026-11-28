// @ts-check
/**
 * 从「小图地址」推出同一张图的「大图地址」。
 *
 * 很多图床把尺寸写进了 URL，搜索结果页给的往往是被缩过的版本：
 * - 搜狐 `cdn.sohucs.com/q_70,c_zoom,w_640/images/2018…jpeg`（w_640 限定宽 640）
 * - 花瓣 `hbimg.huaban.com/xxx_fw658`
 * - 微博 `wx1.sinaimg.cn/orj1080/xxx.jpg`、`/mw690/`、`/thumb150/`
 * - 通用 `xxx-300x200.jpg`、`xxx_300x200.jpg`
 *
 * 处理原则（宁可少做，不可做错）：
 * 1. 只做「去掉尺寸限制」这一类确定性的变换，结果交给下载链验证（404 就用原地址）。
 * 2. 尺寸看起来本来就是大图的（>1200）不动 —— 那不是缩略图，去掉反而 404。
 * 3. 抖音/头条那种带签名的 `~tplv-xxx:1080:1297:q75` 一律不动：签名包含尺寸，改了就 403。
 */

/** 已知 CDN 的尺寸段：直接删掉整段 */
const PATH_RULES = [
  // 搜狐：/q_70,c_zoom,w_640/images/ → /images/（段格式是 键_值，值可能是数字或单词）
  { re: /\/(?:q_[a-z0-9]+)(?:,[a-z]+_[a-z0-9]+)*\/(?=images\/)/i, to: '/', label: '搜狐 CDN 尺寸段' },
  // 微博：/orj1080/ /mw690/ /thumb150/ /bmiddle/ → /large/
  { re: /\/(?:orj\d+|mw\d+|thumb\d+|bmiddle|small|thumbnail)\//i, to: '/large/', label: '微博图床尺寸段' },
  // 花瓣：/xxx_fw658.jpg → /xxx.jpg（花瓣的地址经常没有扩展名，直接以 _fw658 结尾）
  { re: /_fw\d+(?=\.[a-z]{3,4}(?:[?#]|$)|[?#]|$)/i, to: '', label: '花瓣 _fw 尺寸' },
  // 部分站点：/xxx_thumb.jpg、/xxx.small.jpg
  { re: /[._](?:thumb|small|medium)(?=\.[a-z]{3,4}(?:[?#]|$))/i, to: '', label: 'thumb/small 后缀' },
];

/** 文件名里的 `-300x200` / `_640x480`：只在数字像「缩略图尺寸」时去掉 */
function stripSizeSuffix(url) {
  return url.replace(/[-_](\d{2,4})x(\d{2,4})(?=\.[a-z]{3,4}(?:[?#]|$))/gi, (all, w, h) => {
    const W = Number(w);
    const H = Number(h);
    // 与真实拍摄尺寸同一数量级的（>1200）不是缩略图后缀，别动
    if (!W || !H || W < 100 || H < 100 || W > 1200 || H > 1200) return all;
    return '';
  });
}

/**
 * 给出「更清晰」的同图地址候选（不含原地址）。
 * 调用方应把它们排在原地址之前尝试；失败仍可回退原地址。
 * @param {string} raw
 * @returns {string[]}
 */
export function clearerVariants(raw) {
  const url = String(raw || '').trim();
  if (!/^https?:\/\//i.test(url)) return [];
  const out = [];
  for (const rule of PATH_RULES) {
    if (!rule.re.test(url)) continue;
    const next = url.replace(rule.re, /** @type {string} */ (rule.to ?? ''));
    if (next !== url && /^https?:\/\//i.test(next)) out.push(next);
  }
  const sized = stripSizeSuffix(url);
  if (sized !== url) out.push(sized);
  return [...new Set(out)].filter((u) => u !== url);
}

/**
 * 这个地址是不是「一看就是缩略图」。
 * 用来决定要不要为它多抓一次详情页（成本高，不能每条都抓）。
 * @param {string} raw
 * @param {{ minLongSide?: number, width?: number, height?: number }} [known]
 */
export function looksLikeThumb(raw, known = {}) {
  const url = String(raw || '');
  const knownLong = Math.max(Number(known.width) || 0, Number(known.height) || 0);
  const min = Number(known.minLongSide) || 0;
  if (min && knownLong && knownLong < min) return true;
  if (clearerVariants(url).length) return true;
  // 360 / 搜狗自家的缩略图 CDN（p0.so.qhimg.com 这类多级子域也要认）
  if (/\/\/(?:[a-z0-9-]+\.)*(?:qhimg|qhimgc|qhmsg|qhres)\.com\/t0/i.test(url)) return true;
  if (/lizhicdn\.search\.qq\.com/i.test(url)) return true;
  // 百度 /it/u=（含 300×300 占位图）
  if (/baidu\.com\/it\/u=/i.test(url)) return true;
  // 明确带小尺寸的查询参数（值是像素；大值反而是预览图，不算缩略图）
  for (const m of url.matchAll(/[?&](?:w|h|width|height|wid|hei|size)=(\d{1,4})\b/gi)) {
    if (Number(m[1]) > 0 && Number(m[1]) <= 1000) return true;
  }
  // 路径段里的 thumb/small/mini/icon（避免误伤 iconography.jpg 这类文件名）
  if (/(?:^|[/_.-])(?:thumb|thumbnail|small|mini|icon)(?:[/_.-]|$)/i.test(url)) return true;
  return false;
}
