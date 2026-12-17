import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, quiet } from '../api';
import type { CrawlConfig, JobItem } from '../api';
import { subscribeEvents } from '../events';
import type { CrawlFailure, CrawlStatus, Keyword, LogEntry } from '../types';
import { IconPlay, IconStop, IconTrash } from '../components/Icons';
import { confirmDialog } from '../components/Dialogs';
import i18n from '../i18n';
import { useDragPaint } from '../hooks/useDragPaint';

/* ----------------------------- 日志折叠与筛选 ----------------------------- */

type LogLevel = LogEntry['level'];

/** 折叠后的一行：同一「模板」的连续日志合成一条，带次数与最后一条原文 */
interface LogRow {
  key: string;
  t: number;
  level: LogLevel;
  message: string;
  count: number;
}

/**
 * 把 URL、数字、尺寸这些「每次都不一样但语义相同」的片段归一成占位符再比较：
 * 「× 丢弃（重复图片）微博图片 · https://…」几十条本来就是一回事，合成一行 ×N 才看得下去。
 */
function logSig(message: string) {
  return String(message)
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/\d+(?:\.\d+)?/g, '#')
    .slice(0, 140);
}

function collapseLogs(logs: LogEntry[]): LogRow[] {
  const out: LogRow[] = [];
  let lastSig = '';
  for (const l of logs) {
    const sig = `${l.level}|${logSig(l.message)}`;
    const prev = out[out.length - 1];
    if (prev && sig === lastSig) {
      prev.count += 1;
      prev.t = l.t;
      prev.message = l.message;
      continue;
    }
    lastSig = sig;
    out.push({ key: String(l.id), t: l.t, level: l.level, message: l.message, count: 1 });
  }
  return out;
}

/** 失败原因 → 人话短标签（与后端 FAIL_SHORT 对齐；未知 key 用后端给的 reason 文本） */
const FAIL_LABEL: Record<string, string> = {
  dead: '地址失效',
  denied: '源站拒绝',
  gone: '连不上',
  timeout: '超时',
  server: '源站故障',
  notImage: '不是图片',
  oversized: '超过大小上限',
  other: '其它',
};

const LEVEL_LABEL: Record<LogLevel, string> = {
  info: '信息',
  success: '成功',
  warn: '警告',
  error: '错误',
};

/** 采集总结里的一行：左标签右数字，0 也照实列出来 */
function SumRow({ label, value, tone }: { label: string; value: React.ReactNode; tone?: 'ok' | 'warn' }) {
  return (
    <div className="crawl-summary-row">
      <span>{label}</span>
      <b className={tone}>{value}</b>
    </div>
  );
}

export default function Crawl({ onToast }: { onToast: (msg: string, kind?: 'info' | 'error') => void }) {
  const [keywords, setKeywords] = useState<Keyword[]>([]);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  const { rootRef: kwPaintRef, onPointerDownCapture: onKwPaintDown } = useDragPaint<HTMLDivElement>({
    selector: '.kw-row[data-paint-id]',
    isSelected: (id) => pickedRef.current.has(Number(id)),
    apply: (ids, select) =>
      setPicked((prev) => {
        const next = new Set(prev);
        for (const id of ids) {
          const n = Number(id);
          if (select) next.add(n);
          else next.delete(n);
        }
        return next;
      }),
  });
  const [sources, setSources] = useState<Set<string>>(new Set());
  const [pages, setPages] = useState(3);
  const [concurrency, setConcurrency] = useState(5);
  const [minResolution, setMinResolution] = useState(0);
  const [sizeRange, setSizeRange] = useState<{ min: number; max: number }>({ min: 0, max: 0 });
  const [cfg, setCfg] = useState<CrawlConfig | null>(null);
  const [status, setStatus] = useState<CrawlStatus | null>(null);
  const [newKw, setNewKw] = useState('');
  const [tab, setTab] = useState<'log' | 'fail'>('log');
  // 日志筛选与折叠：一屏几百行红字既看不出问题也盖住了有用信息
  const [levels, setLevels] = useState<Set<LogLevel>>(new Set(['info', 'success', 'warn', 'error']));
  const [autoScroll, setAutoScroll] = useState(true);
  /** 失败明细按原因筛选；all = 不过滤 */
  const [failFilter, setFailFilter] = useState<string>('all');
  const logRef = useRef<HTMLDivElement | null>(null);

  /**
   * 采集参数是「改完即存」，以前一律 catch(quiet)：保存失败时输入框里还是新值，
   * 用户以为记住了，下次启动才发现又回到旧参数。至少要说一句。
   */
  const saveCfg = (patch: Record<string, unknown>) => {
    api.saveSettings(patch).catch((err) => onToast(i18n.t('ke0c0abb5', { p0: (err as Error).message })));
  };
  /** 上次没跑完的采集任务（进程退出 / 取消 / 失败），可一键接着采 */
  const [resumable, setResumable] = useState<JobItem | null>(null);

  // 上次没采完的任务：断点续采的入口（用原参数重跑，已入库的靠查重跳过）
  const loadResumable = useCallback(() => {
    api
      .jobs('crawl', 5)
      .then((list) => {
        const bad = list.find((j) => j.status === 'interrupted' || j.status === 'failed' || j.status === 'canceled');
        setResumable(bad && !list.some((j) => j.status === 'running') ? bad : null);
      })
      .catch(quiet);
  }, []);

  useEffect(() => {
    loadResumable();
  }, [loadResumable]);

  /**
   * 任务从「运行中」变成「已结束」时重查一次断点续采。
   * 以前只在挂载时查，采集失败/取消后横幅不会出现，必须切到别的页面再回来。
   */
  const prevRunning = useRef(false);
  useEffect(() => {
    const nowRunning = !!status?.running;
    if (prevRunning.current && !nowRunning) loadResumable();
    prevRunning.current = nowRunning;
  }, [status?.running, loadResumable]);

  useEffect(() => {
    api
      .keywords()
      .then((list) => {
        setKeywords(list);
        setPicked(new Set(list.filter((k) => k.enabled).map((k) => k.id)));
      })
      .catch(quiet);
    // 源列表与采集参数全部来自后端：前端不再维护第二份副本，阈值也就真的是后端在用的那份
    api
      .crawlConfig()
      .then((c) => {
        setCfg(c);
        setSources(new Set(c.sources.filter((s) => s.kind === 'crawl' && s.enabled).map((s) => s.key)));
        setPages(c.crawl.pagesPerKeyword || 3);
        setConcurrency(c.crawl.concurrency || 5);
        setMinResolution(c.crawl.minResolution || 0);
        setSizeRange({ min: c.crawl.minFileSize || 0, max: c.crawl.maxFileSize || 0 });
      })
      .catch(quiet);
  }, []);

  const crawlSources = (cfg?.sources || []).filter((s) => s.kind === 'crawl');
  const maxPages = cfg?.limits.maxPages ?? 20;
  const maxConcurrency = cfg?.limits.maxConcurrency ?? 12;

  const refresh = useCallback(() => {
    api.crawlStatus().then(setStatus).catch(quiet);
  }, []);

  useEffect(() => {
    refresh();
    // 采集进度改为订阅 job 事件（原 1s 轮询）
    const off = subscribeEvents('job', (d) => {
      if (d?.crawl) setStatus(d.crawl as CrawlStatus);
    });
    return () => {
      off();
    };
  }, [refresh]);

  useEffect(() => {
    if (!autoScroll) return;
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [status?.logs.length, tab, autoScroll]);

  /* 折叠 + 级别过滤：先按级别筛，再折叠连续同模板的日志 */
  const logRows = useMemo(() => {
    const list = (status?.logs || []).filter((l) => levels.has(l.level));
    return collapseLogs(list);
  }, [status?.logs, levels]);

  /* 失败原因分组（按 reasonKey 归类，404/超时/拒绝分开看） */
  const failGroups = useMemo(() => {
    const map = new Map<string, number>();
    for (const f of status?.failures || []) {
      const key = f.reasonKey || 'other';
      map.set(key, (map.get(key) || 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  }, [status?.failures]);

  const visibleFailures = useMemo(() => {
    const list: CrawlFailure[] = (status?.failures || []).slice().reverse();
    if (failFilter === 'all') return list;
    return list.filter((f) => (f.reasonKey || 'other') === failFilter);
  }, [status?.failures, failFilter]);

  const retryableCount = status?.failureSummary?.retryable ?? 0;

  const start = async () => {
    const list = keywords.filter((k) => picked.has(k.id)).map((k) => k.text);
    // 以前空选也会发请求：把「全不勾」的空数组丢给服务端，服务端要么回一句
    // 干巴巴的报错，要么（旧逻辑）回落成设置里的源，勾掉的东西等于没生效
    if (!list.length) return onToast(i18n.t('k54361528'));
    if (!sources.size) return onToast(i18n.t('kbd6c86d5'));
    try {
      const res = await api.crawlStart({ keywords: list, sources: [...sources], pages });
      if (!res.ok) {
        onToast(res.message || i18n.t('kefb08e91'));
        return;
      }
      onToast(i18n.t('k33b9face', { p0: list.length, p1: sources.size, p2: pages }));
      setTab('log');
      refresh();
    } catch (err) {
      onToast(i18n.t('kd96e3f54', { p0: (err as Error).message }), 'error');
    }
  };

  const stop = async () => {
    try {
      await api.crawlStop();
      onToast(i18n.t('ka7ad5d41'));
      refresh();
      // 收尾（flush 死链 / 落失败清单）是异步的：2 秒后再查一次断点续采，
      // 让「上次采集未完成」横幅在停止后就能出现，不用切页刷新
      window.setTimeout(loadResumable, 2000);
    } catch (err) {
      onToast(i18n.t('k8ce513f7', { p0: (err as Error).message }), 'error');
    }
  };

  /**
   * 只重采失败项。
   * 以前这里调的是 api.retryJob（整任务重跑）：几千张已入库的图要再搜一遍、再查重一遍，
   * 用户点「重采失败」等来的却是整库重采。现在只重新下载失败清单里仍可重试的地址。
   */
  const retryFailed = async () => {
    try {
      const r = await api.crawlRetryFailed();
      onToast(`已开始重采 ${r.count ?? 0} 条失败项（不再重新搜索关键词）`);
      setTab('log');
      refresh();
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const toggleLevel = (lv: LogLevel) => {
    setLevels((prev) => {
      const next = new Set(prev);
      if (next.has(lv)) next.delete(lv);
      else next.add(lv);
      // 全关等于看不见任何日志，退回全开而不是留一块空白
      return next.size ? next : new Set(['info', 'success', 'warn', 'error'] as LogLevel[]);
    });
  };

  const addKeyword = async () => {
    const text = newKw.trim();
    if (!text) return;
    try {
      const res = await api.addKeyword(text);
      setKeywords(res.keywords);
      setPicked((prev) => new Set([...prev, ...res.keywords.filter((k) => k.text === text).map((k) => k.id)]));
      setNewKw('');
    } catch (err) {
      onToast(i18n.t('kf900d86b', { p0: (err as Error).message }), 'error');
    }
  };

  const removeKeyword = async (id: number) => {
    const kw = keywords.find((k) => k.id === id);
    if (!(await confirmDialog(i18n.t('kCrawlDelKwConfirm', { p0: kw?.text || '' })))) return;
    try {
      const res = await api.deleteKeyword(id);
      setKeywords(res.keywords);
      setPicked((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    } catch (err) {
      onToast(i18n.t('k417c440d', { p0: (err as Error).message }), 'error');
    }
  };

  const stats = status?.stats;
  const running = !!status?.running;
  const search = status?.search || { total: 0, done: 0, failed: 0 };
  const download = status?.download || { queued: 0, done: 0, active: 0, saved: 0, failed: 0 };
  /** 已发现但还没处理完的下载（不等于 0 才说明队列在跑，避免把 done/queued 误读成待下载） */
  const pendingDownloads = Math.max(0, download.queued - download.done);
  /** 已下载但还在入库（查重 / 画质判定）的张数：解释「已下载 305、已保存 45」的差值 */
  const ingesting = download.ingesting ?? 0;
  /** 入库阶段被门槛丢弃的总数：分辨率 / 文件过小 / 格式 / 重复 / 过大 / 知识库低分 */
  const skippedTotal = stats
    ? stats.dropped.lowres +
      stats.dropped.small +
      stats.dropped.format +
      stats.dropped.duplicate +
      stats.dropped.oversize +
      stats.dropped.aiFilter
    : 0;
  const searchPct = search.total ? Math.min(100, (search.done / search.total) * 100) : 0;
  const downloadPct = download.queued ? Math.min(100, (download.done / download.queued) * 100) : 0;
  /** 候选里「库里已有 / 本轮前面出现过」而跳过的部分（候选 = 新增 + 死链 + 已采过） */
  const seenSkipped = stats
    ? Math.max(0, stats.candidates - stats.newCandidates - (stats.deadSkipped ?? 0))
    : 0;
  /** 下载成功：done 里还包含下载失败，真正拿到图的看 downloaded */
  const downloadOk = stats?.downloaded ?? Math.max(0, download.done - download.failed);
  /** 下载失败按原因汇总（入库失败不在这张表里，单独算） */
  const failReasons = Object.entries(stats?.failedByReason ?? {})
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1]);
  const downloadFail = failReasons.reduce((sum, [, n]) => sum + n, 0);
  /** 入库批量异常的失败：download.failed 里除去下载失败的部分 */
  const ingestFailed = Math.max(0, download.failed - downloadFail);
  const phaseText = running
    ? status?.current
      ? i18n.t('k39158c8e', { p0: status.current.keyword, p1: status.current.source, p2: status.current.page })
      : i18n.t('kdcfb6890')
    : i18n.t('k87bb5bbc');

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">{i18n.t('ke8bc2616')}</h1>
          <div className="page-sub">{i18n.t('k212894dc')}</div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {running ? (
            <button className="btn danger" onClick={stop}>
              <IconStop /> {i18n.t('kfa3b4b21')}
            </button>
          ) : (
            <button className="btn primary" onClick={start}>
              <IconPlay /> {i18n.t('k4b75b162')}
            </button>
          )}
        </div>
      </div>

      {/* 中断的采集：以前进程一退任务就凭空消失，现在能接着采（增量查重，不会重复下载） */}
      {resumable && !running && (
        <div className="card" style={{ marginBottom: 12, display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ flex: 1, fontSize: 12.5 }}>
            上次采集未完成（{resumable.title || i18n.t('k9a93158c')}，已采 {resumable.done}/{resumable.total || '?'}），
            可以继续采完剩下的关键词。
          </span>
          <button
            className="btn sm"
            onClick={async () => {
              try {
                await api.retryJob(resumable.id);
                onToast(i18n.t('k4c767e26'));
                setResumable(null);
                refresh();
              } catch (err) {
                onToast((err as Error).message, 'error');
              }
            }}
          >
            {i18n.t('k10b3b81c')}
          </button>
          <button className="btn sm" onClick={() => setResumable(null)}>
            {i18n.t('kc0d5d68f')}
          </button>
        </div>
      )}

      <div className="crawl-layout">
        <div className="card">
          <h4 className="section-title">关键词（{picked.size}/{keywords.length}）</h4>
          <div className="kw-list" ref={kwPaintRef} onPointerDownCapture={onKwPaintDown}>
            {keywords.map((k) => (
              <div className="kw-row" key={k.id} data-paint-id={k.id}>
                <input
                  type="checkbox"
                  checked={picked.has(k.id)}
                  onChange={() =>
                    setPicked((prev) => {
                      const next = new Set(prev);
                      if (next.has(k.id)) next.delete(k.id);
                      else next.add(k.id);
                      return next;
                    })
                  }
                />
                <span>{k.text}</span>
                <button className="del" onClick={() => removeKeyword(k.id)} title={i18n.t('k2f4aaddd')}>
                  <IconTrash />
                </button>
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="input"
              style={{ flex: 1 }}
              placeholder={i18n.t('k9715b09d')}
              value={newKw}
              onChange={(e) => setNewKw(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && addKeyword()}
            />
            <button className="btn" onClick={addKeyword}>
              {i18n.t('kb58c7549')}
            </button>
          </div>

          <h4 className="section-title" style={{ marginTop: 20 }}>
            {i18n.t('kad00783c')}
          </h4>
          {crawlSources.map((s) => (
            <div className="switch-row" key={s.key} title={s.hint}>
              <span>
                {s.label}
                {s.needsCookie && (
                  <span className={`src-hint${s.configured ? ' ok' : ''}`}>
                    {s.configured ? i18n.t('kda208e9c') : i18n.t('k47d2f2f9')}
                  </span>
                )}
              </span>
              <input
                type="checkbox"
                checked={sources.has(s.key)}
                onChange={() => {
                  const next = new Set(sources);
                  if (next.has(s.key)) next.delete(s.key);
                  else next.add(s.key);
                  setSources(next);
                  // 记住本次选择（副作用不放 setState updater：React 严格模式会
                  // 双调用 updater，同一份设置被写两次；副作用还可能被丢弃）
                  saveCfg({ sources: Object.fromEntries(crawlSources.map((x) => [x.key, next.has(x.key)])) });
                }}
              />
            </div>
          ))}

          <div className="field" style={{ marginTop: 16 }}>
            <label>{i18n.t('k5d6b0386')}</label>
            <input
              className="input"
              type="number"
              min={1}
              max={maxPages}
              value={pages}
              onChange={(e) => setPages(Math.max(1, Math.min(maxPages, Number(e.target.value) || 1)))}
              // 记住页数选择：blur 再落盘，避免每敲一个数字就写一次设置
              onBlur={() => saveCfg({ pagesPerKeyword: pages })}
            />
            <div className="hint">{i18n.t('k36c80b5f')}</div>
          </div>

          {/* 并发与画质阈值：后端一直支持（settings.concurrency / minResolution / minFileSize /
              maxFileSize），但界面上没有入口，等于「能调却调不到」 */}
          <div className="field">
            <label>下载并发（1-{maxConcurrency}）</label>
            <input
              className="input"
              type="number"
              min={1}
              max={maxConcurrency}
              value={concurrency}
              onChange={(e) =>
                setConcurrency(Math.max(1, Math.min(maxConcurrency, Number(e.target.value) || 1)))
              }
              onBlur={() => saveCfg({ concurrency })}
            />
            <div className="hint">{i18n.t('k26bbcec6')}</div>
          </div>

          <div className="field">
            <label>{i18n.t('k6c6abedf')}</label>
            <input
              className="input"
              type="number"
              min={0}
              max={10000}
              step={100}
              value={minResolution}
              onChange={(e) => setMinResolution(Math.max(0, Number(e.target.value) || 0))}
              onBlur={() => saveCfg({ minResolution })}
            />
            <div className="hint">{i18n.t('k1918f87b')}</div>
          </div>

          <div className="field">
            <label>{i18n.t('k950c41d4')}</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="input"
                type="number"
                min={0}
                max={200}
                value={sizeRange.min}
                onChange={(e) => setSizeRange({ ...sizeRange, min: Math.max(0, Number(e.target.value) || 0) })}
                onBlur={() => saveCfg({ minFileSize: sizeRange.min })}
                placeholder={i18n.t('k5e02aac4')}
              />
              <input
                className="input"
                type="number"
                min={0}
                max={200}
                value={sizeRange.max}
                onChange={(e) => setSizeRange({ ...sizeRange, max: Math.max(0, Number(e.target.value) || 0) })}
                onBlur={() => saveCfg({ maxFileSize: sizeRange.max })}
                placeholder={i18n.t('kf98b9af1')}
              />
            </div>
            <div className="hint">{i18n.t('k5323e1a8')}</div>
          </div>
        </div>

        <div className="card">
          <h4 className="section-title">
            {i18n.t('k55845271')}
            <span style={{ color: 'var(--muted)', fontWeight: 400, fontSize: 12 }}>{phaseText}</span>
          </h4>

          {/* 汇总条：一行看清当前三阶段状态 */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr 1fr',
              gap: 10,
              marginBottom: 12,
            }}
          >
            <div className="crawl-phase">
              <div className="crawl-phase-num">①</div>
              <div style={{ flex: 1 }}>
                <div className="crawl-phase-label">{i18n.t('k5a3d0e72')}</div>
                <div className="crawl-phase-num-big">
                  {search.done}
                  <span className="crawl-phase-total">/{search.total}</span>
                  {search.failed > 0 && (
                    <span className="crawl-phase-fail">· {i18n.t('kf6a3b2c1')} {search.failed}</span>
                  )}
                </div>
                <div className="progress-track sm" style={{ marginTop: 4 }}>
                  <div className="progress-fill" style={{ width: `${searchPct}%` }} />
                </div>
              </div>
            </div>
            <div className="crawl-phase">
              <div className="crawl-phase-num">②</div>
              <div style={{ flex: 1 }}>
                <div className="crawl-phase-label">{i18n.t('k044526b2')}</div>
                <div className="crawl-phase-num-big">
                  {download.done}
                  <span className="crawl-phase-total">/{download.queued}</span>
                  {download.active > 0 && (
                    <span className="crawl-phase-fail" style={{ color: 'var(--warn)' }}>
                      · {download.active} {i18n.t('kd4c55b0d')}
                    </span>
                  )}
                </div>
                <div className="progress-track sm" style={{ marginTop: 4 }}>
                  <div className="progress-fill" style={{ width: `${downloadPct}%` }} />
                </div>
                <div className="counter-sub" style={{ marginTop: 2 }}>
                  待下载 {pendingDownloads}
                </div>
              </div>
            </div>
            <div className="crawl-phase">
              <div className="crawl-phase-num">③</div>
              <div style={{ flex: 1 }}>
                <div className="crawl-phase-label">{i18n.t('kf8dfedcd')}</div>
                <div className="crawl-phase-num-big" style={{ color: 'var(--ok)' }}>
                  {download.saved}
                  {download.failed > 0 && (
                    <span className="crawl-phase-fail">· {i18n.t('kf6a3b2c1')} {download.failed}</span>
                  )}
                </div>
                {ingesting > 0 ? (
                  <div className="counter-sub" style={{ marginTop: 2 }}>
                    入库中 {ingesting}
                  </div>
                ) : (
                  <div className="counter-sub" style={{ marginTop: 2 }}>
                    已下载 {download.done} · 跳过 {skippedTotal}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 统计：一行数字卡，点开失败数自动切到失败 tab */}
          <div className="counter-grid" style={{ marginTop: 6 }}>
            <div className="counter">
              <div className="k">{i18n.t('kf21434be')}</div>
              <div className="v">{stats?.candidates ?? 0}</div>
            </div>
            <div className="counter">
              <div className="k">{i18n.t('k9719fec8')}</div>
              <div className="v">{download.done}</div>
              {/* 备用地址救回 / 详情页升级 / 去尺寸取大图：说明「不是跳过，是换源或拿到更大的图」 */}
              {!!stats?.fallbackUsed && (
                <div className="counter-sub">备用地址救回 {stats.fallbackUsed}</div>
              )}
              {!!stats?.detailUpgraded && (
                <div className="counter-sub">详情页取到原图 {stats.detailUpgraded}</div>
              )}
              {!!stats?.upscaled && <div className="counter-sub">去尺寸取大图 {stats.upscaled}</div>}
            </div>
            <div className="counter">
              <div className="k">{i18n.t('kf8dfedcd')}</div>
              <div className="v" style={{ color: 'var(--ok)' }}>{download.saved}</div>
            </div>
            <div className="counter">
              <div className="k">{i18n.t('k92636e8c')}</div>
              <div className="v" style={{ color: 'var(--warn)' }}>{skippedTotal}</div>
              <div className="counter-sub">
                分辨率 {stats?.dropped?.lowres ?? 0} · 过小 {stats?.dropped?.small ?? 0} · 重复{' '}
                {stats?.dropped?.duplicate ?? 0}
                {!!stats?.dropped?.aiFilter && ` · 低质 ${stats.dropped.aiFilter}`}
                {!!stats?.dropped?.format && ` · 格式 ${stats.dropped.format}`}
                {!!stats?.dropped?.oversize && ` · 过大 ${stats.dropped.oversize}`}
                {!!stats?.smallRejected && ` · 预筛 ${stats.smallRejected}`}
              </div>
            </div>
            <div className="counter">
              <div className="k">{i18n.t('kacd5cb84')}</div>
              <div
                className="v"
                style={{ color: status?.failureCount ? 'var(--err)' : undefined, cursor: status?.failureCount ? 'pointer' : undefined }}
                onClick={() => status?.failureCount && setTab('fail')}
                title={status?.failureCount ? i18n.t('k974a6b93') : undefined}
              >
                {status?.failureCount ?? 0}
              </div>
              {!!status?.failureCount && (
                <div className="counter-sub">
                  可重试 {retryableCount}
                  {!!stats?.failedByReason?.dead && ` · 地址失效 ${stats.failedByReason.dead}`}
                </div>
              )}
            </div>
          </div>

          {!!stats?.clipCheckFailed && (
            <div style={{ marginTop: 8, fontSize: 12, color: 'var(--warn)' }}>
              注意：本次有 {stats.clipCheckFailed} 张图的向量查重没跑成
              {stats.clipCheckError ? `（${stats.clipCheckError}）` : ''}，只做了 pHash 查重 ——
              这些图可能与库里已有素材重复。
            </div>
          )}

          {/* 采集总结：结束后把每一项都摊开，避免「下载很多、保存很少」看不出账 */}
          {!running && stats && (
            <div className="crawl-summary">
              <div className="crawl-summary-title">
                本次采集总结
                {status?.endedAt && (
                  <span className="muted">
                    结束于 {new Date(status.endedAt).toLocaleTimeString('zh-CN', { hour12: false })}
                  </span>
                )}
              </div>
              <div className="crawl-summary-grid">
                {/* 「只重采失败项」没有搜索阶段（total=0）：不占一列 0/0 */}
                {search.total > 0 && (
                  <div className="crawl-summary-col">
                    <h5>① 搜索</h5>
                    <SumRow label="搜索完成" value={`${search.done} / ${search.total} 页`} />
                    <SumRow label="搜索失败页" value={search.failed} tone={search.failed ? 'warn' : undefined} />
                    <SumRow label="候选图片" value={stats.candidates} />
                    <SumRow label="新增候选" value={stats.newCandidates} />
                    <SumRow label="已采过跳过" value={seenSkipped} />
                    <SumRow label="已知死链跳过" value={stats.deadSkipped ?? 0} />
                    <SumRow label="占位图跳过" value={stats.thumbRejected ?? 0} />
                    <SumRow label="小图预筛跳过" value={stats.smallRejected ?? 0} />
                    <SumRow label="字段校验剔除" value={stats.rejected ?? 0} />
                  </div>
                )}
                <div className="crawl-summary-col">
                  <h5>② 下载</h5>
                  <SumRow label="下载成功" value={downloadOk} tone="ok" />
                  <SumRow label="下载失败" value={downloadFail} tone={downloadFail ? 'warn' : undefined} />
                  <SumRow label="备用地址救回" value={stats.fallbackUsed ?? 0} />
                  <SumRow label="详情页取回原图" value={stats.detailUpgraded ?? 0} />
                  <SumRow label="去尺寸取大图" value={stats.upscaled ?? 0} />
                  <SumRow label="主地址失效换备用" value={stats.deadPrimarySwitched ?? 0} />
                </div>
                <div className="crawl-summary-col">
                  <h5>③ 入库</h5>
                  <SumRow label="采集成功（保存）" value={download.saved} tone="ok" />
                  <SumRow label="重复跳过" value={stats.dropped.duplicate} />
                  <SumRow label="分辨率过低" value={stats.dropped.lowres} />
                  <SumRow label="文件过小" value={stats.dropped.small} />
                  <SumRow label="知识库评分过低" value={stats.dropped.aiFilter} />
                  <SumRow label="格式不支持" value={stats.dropped.format} />
                  <SumRow label="文件过大" value={stats.dropped.oversize} />
                  <SumRow label="入库失败" value={ingestFailed} tone={ingestFailed ? 'warn' : undefined} />
                  {ingesting > 0 && <SumRow label="仍在入库" value={ingesting} tone="warn" />}
                </div>
              </div>
              {failReasons.length > 0 && (
                <div className="crawl-summary-fails">
                  失败原因：{failReasons.map(([k, n]) => `${FAIL_LABEL[k] || k} ${n}`).join(' · ')}
                  {retryableCount > 0 ? ` · 其中可重试 ${retryableCount}` : ''}
                </div>
              )}
            </div>
          )}

          <div className="crawl-log-bar">
            <button className={`chip${tab === 'log' ? ' active' : ''}`} onClick={() => setTab('log')}>
              {i18n.t('ka94180c2')}
            </button>
            <button className={`chip${tab === 'fail' ? ' active' : ''}`} onClick={() => setTab('fail')}>
              失败明细（{status?.failureCount ?? 0}）
            </button>
            <span className="crawl-log-spacer" />
            {!running && (status?.failureCount ?? 0) > 0 && (
              <button
                className="btn sm"
                disabled={retryableCount === 0}
                onClick={retryFailed}
                title={
                  retryableCount > 0
                    ? `只重新下载失败清单里仍可重试的 ${retryableCount} 条地址，不会重新搜索关键词`
                    : '剩余失败项都是永久失效（404/410）、源站拒绝或不是图片，重试不会成功'
                }
              >
                只重采失败项{retryableCount > 0 ? `（${retryableCount}）` : ''}
              </button>
            )}
          </div>

          {tab === 'log' ? (
            <>
              <div className="log-toolbar">
                {(['info', 'success', 'warn', 'error'] as LogLevel[]).map((lv) => (
                  <button
                    key={lv}
                    className={`log-filter ${lv}${levels.has(lv) ? ' on' : ''}`}
                    onClick={() => toggleLevel(lv)}
                    aria-pressed={levels.has(lv)}
                  >
                    <span className="dot" />
                    {LEVEL_LABEL[lv]}
                  </button>
                ))}
                <span className="crawl-log-spacer" />
                <label className="log-auto">
                  <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} />
                  自动滚动
                </label>
              </div>
              <div className={`log-panel${autoScroll ? ' auto' : ''}`} ref={logRef}>
                {logRows.length ? (
                  logRows.map((r) => (
                    <div className={`log-line ${r.level}`} key={r.key}>
                      <span className="time">{new Date(r.t).toLocaleTimeString('zh-CN', { hour12: false })}</span>
                      <span className="msg">{r.message}</span>
                      {r.count > 1 && (
                        <span className="log-count" title="相同日志已折叠">
                          ×{r.count}
                        </span>
                      )}
                    </div>
                  ))
                ) : (
                  <div className="log-empty">{i18n.t('kdc4179a6')}</div>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="log-toolbar fail-groups">
                <button
                  className={`chip${failFilter === 'all' ? ' active' : ''}`}
                  onClick={() => setFailFilter('all')}
                >
                  全部 {status?.failureCount ?? 0}
                </button>
                {failGroups.map(([key, n]) => (
                  <button
                    key={key}
                    className={`chip fail-chip ${key}${failFilter === key ? ' active' : ''}`}
                    onClick={() => setFailFilter(failFilter === key ? 'all' : key)}
                  >
                    {FAIL_LABEL[key] || key} {n}
                  </button>
                ))}
                {retryableCount === 0 && (status?.failureCount ?? 0) > 0 && (
                  <span className="fail-hint">这些失败重试也不会成功（地址已失效 / 源站拒绝 / 不是图片）</span>
                )}
              </div>
              <div className="log-panel fail-panel">
                {visibleFailures.length ? (
                  visibleFailures.map((f) => (
                    <div className="fail-row" key={f.id}>
                      <div className="fail-head">
                        <span className={`fail-tag ${f.reasonKey || 'other'}`}>
                          {f.reasonKey ? FAIL_LABEL[f.reasonKey] || f.reasonKey : f.reason}
                        </span>
                        <span className="fail-src">
                          {f.source}
                          {f.keyword ? ` · ${f.keyword}` : ''}
                        </span>
                        <span className="fail-time">
                          {new Date(f.t).toLocaleTimeString('zh-CN', { hour12: false })}
                        </span>
                        <span className={`fail-retry ${f.retryable === false ? 'no' : 'yes'}`}>
                          {f.retryable === false ? '不重试' : '可重试'}
                        </span>
                      </div>
                      <div className="fail-msg">
                        {f.message}
                        {f.url && (
                          <span className="fail-url" title={f.url}>
                            {f.url}
                          </span>
                        )}
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="log-empty">{i18n.t('k6cabb785')}</div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
