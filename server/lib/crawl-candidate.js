// @ts-check
/**
 * 采集候选的入队决策。
 *
 * 单独拆出来是为了能被单元测试覆盖 —— 这段逻辑决定「哪些图会进下载队列」，
 * 一旦写错就是整批漏采或整批白下载，比日志格式重要得多。
 */

/**
 * @typedef {object} CrawlCandidate
 * @property {string} url 列表页给的主地址
 * @property {string[]} [alts] 搜索引擎托管的备用副本
 */

/**
 * @typedef {object} CandidatePlan
 * @property {'skip'|'dead'|'keep'} action
 * @property {boolean} [switched] 主地址已判死、改走备用副本
 */

/**
 * @param {CrawlCandidate} item
 * @param {{ isKnownUrl: (url: string) => boolean, isDead: (url: string) => boolean }} deps
 * @returns {CandidatePlan}
 */
export function planCandidate(item, { isKnownUrl, isDead }) {
  const url = String(item?.url || '');
  if (!url) return { action: 'skip' };
  const alts = Array.isArray(item?.alts) ? item.alts.filter((u) => typeof u === 'string' && u) : [];

  /**
   * 增量采集：主地址采过要跳过，用备用副本采过的也要跳过。
   * 靠备用副本入库的图，source_url 记的是副本地址；只比对主地址的话，
   * 下一轮会再下载一遍、再被 pHash 判重丢掉。
   */
  if (isKnownUrl(url) || alts.some((u) => isKnownUrl(u))) return { action: 'skip' };

  /**
   * 主地址判死不代表整条候选没用：搜索引擎的备用副本往往还活着。
   * 只有「主地址 + 全部备用」都判死才算死链。
   */
  const primaryDead = isDead(url);
  if (primaryDead && !alts.some((u) => !isDead(u))) return { action: 'dead' };
  return { action: 'keep', switched: primaryDead };
}
