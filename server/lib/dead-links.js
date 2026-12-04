// @ts-check
/**
 * 采集死链缓存。
 *
 * 为什么要落盘：图片搜索源返回的直链有相当一部分早已失效（站点清理、CDN 换域名、
 * 防盗链收紧），表现为「同一个词采三次，每次都在同一批 URL 上撞 404」。
 * 这些 URL 不会自己复活，重试只是白等；更糟的是它们会刷满失败清单，
 * 用户看到的「275 条失败」里大半是三遍同样的死链。
 *
 * 所以把「服务端明确判死」的直链记下来（404 / 410 / 域名不存在），
 * 后续采集直接跳过，并在日志里如实说明跳过了多少条。
 * 只记永久失败：超时、5xx、429 都是临时状态，不能进这张表。
 *
 * 存储：<用户数据目录>/data/crawl/dead-links.json（无 BOM 的纯 JSON）。
 * 条目 30 天过期（站点可能恢复），上限 2 万条（超出按最旧淘汰）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.js';

const DIR = path.join(DATA_DIR, 'crawl');
const FILE = path.join(DIR, 'dead-links.json');
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 20000;
/** 写盘节流：采集过程中可能一秒判死几十条，没必要每条都 fs.writeFileSync */
const WRITE_GAP_MS = 3000;

/** @type {Map<string, number> | null} url → 判死时间戳 */
let cache = null;
let dirty = false;
/** @type {any} 定时器句柄：Node 返回 Timeout 对象（有 unref），浏览器类型是 number */
let writeTimer = 0;

function load() {
  if (cache) return cache;
  cache = new Map();
  try {
    const raw = fs.readFileSync(FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed?.links) ? parsed.links : [];
    const now = Date.now();
    for (const it of list) {
      const url = String(it?.url || '');
      const at = Number(it?.at) || 0;
      if (!url || !at || now - at > TTL_MS) continue;
      cache.set(url, at);
    }
  } catch {
    // 文件不存在 / 损坏都当作空表：损坏的死链表不能变成「所有图都跳过」
  }
  return cache;
}

function flush() {
  writeTimer = 0;
  if (!dirty || !cache) return;
  dirty = false;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const now = Date.now();
    const links = [];
    for (const [url, at] of cache) {
      if (now - at > TTL_MS) continue;
      links.push({ url, at });
    }
    // 超出上限时按时间从新到旧保留
    links.sort((a, b) => b.at - a.at);
    const keep = links.slice(0, MAX_ENTRIES);
    cache.clear();
    for (const it of keep) cache.set(it.url, it.at);
    fs.writeFileSync(FILE, JSON.stringify({ version: 1, links: keep }), 'utf8');
  } catch (err) {
    console.warn('[crawl] 写入死链缓存失败（本次仍按内存判断）：', err instanceof Error ? err.message : err);
  }
}

function scheduleWrite() {
  dirty = true;
  if (writeTimer) return;
  writeTimer = /** @type {any} */ (setTimeout(flush, WRITE_GAP_MS));
  // 采集任务结束时进程可能直接退出，不该被一个定时器吊住
  if (typeof writeTimer?.unref === 'function') writeTimer.unref();
}

/** 这条直链是否已被判定为永久失效 */
export function isDeadLink(url) {
  const u = String(url || '');
  if (!u) return false;
  const at = load().get(u);
  if (!at) return false;
  if (Date.now() - at > TTL_MS) {
    load().delete(u);
    scheduleWrite();
    return false;
  }
  return true;
}

/** 记一条永久失效的直链（404 / 410 / 域名不存在） */
export function rememberDeadLink(url) {
  const u = String(url || '');
  if (!u) return;
  load().set(u, Date.now());
  scheduleWrite();
}

export function deadLinkCount() {
  return load().size;
}

/** 立刻落盘（任务结束时调用，避免进程退出丢掉这一轮的判死结果） */
export function flushDeadLinks() {
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = 0;
  }
  flush();
}

/** 清空死链表（设置页「重新尝试已失效链接」用） */
export function clearDeadLinks() {
  load().clear();
  dirty = true;
  flushDeadLinks();
  return true;
}
