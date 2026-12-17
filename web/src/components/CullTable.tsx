/**
 * 选片台（#7）：大图预览 + 右侧 AI 评估面板 + 底部胶片条拖选。
 *
 * 设计取舍：
 * - 一块屏里完成「看 · 评 · 标 · 写」：主区大图，右侧逐项列出离线 AI 的 清晰度/曝光/构图/表情/综合（#5 的 image_scores，
 *   未打分一键补打），星级（1–5 / 0 清零）、色标（7 色 / Backspace 清除）、精选（F）随手打。
 * - 所有改动通过 bulkMetadata 即时落库（多选时批量应用），顶部「写入 XMP」把整批结果写进 sidecar，
 *   Lightroom / Capture One 直接读（rating → xmp:Rating，色标 → xmp:Label）。
 * - 胶片条拖选：按住一张往左右拖，掠过哪些就选哪些（range 选区）；Shift+←/→ 也能扩展选区。
 *   多选时面板上的星级/色标/精选作用于整个选区。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, desktop, openWith, revealFile } from '../api';
import type { ImageItem } from '../types';
import { IconClose, IconHeart, IconStar, IconWand } from './Icons';
import { confirmDialog } from './Dialogs';
import i18n from '../i18n';

interface Props {
  ids: number[];
  onClose: () => void;
  onDone: () => void;
  onExifShift: (ids: number[]) => void;
  onToast: (msg: string, kind?: 'info' | 'error') => void;
}

/** 色标（与批量编辑弹窗一致） */
const COLORS: { key: string; hex: string }[] = [
  { key: 'red', hex: '#e5484d' },
  { key: 'orange', hex: '#f76b15' },
  { key: 'yellow', hex: '#e2a300' },
  { key: 'green', hex: '#30a46c' },
  { key: 'blue', hex: '#3b82f6' },
  { key: 'purple', hex: '#8b5cf6' },
  { key: 'gray', hex: '#8b8b8b' },
];
const colorHex = (key: string) => COLORS.find((c) => c.key === key)?.hex || 'transparent';
const COLOR_LABEL_KEY: Record<string, string> = {
  red: 'kCtColorRed',
  orange: 'kCtColorOrange',
  yellow: 'kCtColorYellow',
  green: 'kCtColorGreen',
  blue: 'kCtColorBlue',
  purple: 'kCtColorPurple',
  gray: 'kCtColorGray',
};
/** 6–9 对应红/黄/绿/蓝（Lightroom 习惯） */
const KEY_COLORS = ['red', 'yellow', 'green', 'blue'];

const imgSrc = (it: ImageItem) => it.url || `/api/images/${it.id}/preview`;

function ScoreBar({ label, v }: { label: string; v: number }) {
  const none = v < 0;
  const pct = none ? 0 : Math.max(0, Math.min(100, v));
  const tone = none ? 'na' : v >= 70 ? 'good' : v >= 45 ? 'mid' : 'bad';
  return (
    <div className="ct-score">
      <span className="ct-score-l">{label}</span>
      <div className="ct-bar">
        <i className={`ct-bar-fill ${tone}`} style={{ width: `${pct}%` }} />
      </div>
      <span className="ct-score-v">{none ? '—' : Math.round(v)}</span>
    </div>
  );
}

export default function CullTable({ ids, onClose, onDone, onExifShift, onToast }: Props) {
  const [queue, setQueue] = useState<ImageItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadErr, setLoadErr] = useState('');
  const [cur, setCur] = useState(0);
  /** 胶片条多选范围 [a, b]（含端点）；null = 只选当前一张 */
  const [range, setRange] = useState<[number, number] | null>(null);
  const [busy, setBusy] = useState(false);
  const [writing, setWriting] = useState(false);
  const [scoring, setScoring] = useState(false);
  const [batchBusy, setBatchBusy] = useState('');
  const [faceBusy, setFaceBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [xmpNote, setXmpNote] = useState('');
  const anchorRef = useRef<number | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);

  const reload = useCallback(() => {
    const curIds = queue.map((it) => it.id);
    if (!curIds.length) return;
    api
      .imagesByIds(curIds)
      .then((r) => {
        setQueue(r.items);
        setCur((c) => Math.max(0, Math.min(r.items.length - 1, c)));
      })
      .catch(() => {
        /* 刷新失败保留本地态，下次操作还会再试 */
      });
    // 仅失败回滚时调用；queue 只在当下取一次快照
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue]);

  useEffect(() => {
    let alive = true;
    api
      .imagesByIds(ids)
      .then((r) => {
        if (!alive) return;
        setQueue(r.items);
        setLoaded(true);
      })
      .catch((err: Error) => {
        if (!alive) return;
        setLoaded(true);
        setLoadErr(err.message);
        onToast(err.message, 'error');
      });
    return () => {
      alive = false;
    };
    // 只在打开时取一次；ids 由父级固定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const item = queue[cur];

  const openExternal = async (app: 'photoshop' | 'lightroom' | 'reveal') => {
    if (!item) return;
    try {
      if (app === 'reveal') await revealFile(item.path);
      else await openWith(item.path, app);
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const targetIds = useCallback((): number[] => {
    if (range) return queue.slice(range[0], range[1] + 1).map((it) => it.id);
    const it = queue[cur];
    return it ? [it.id] : [];
  }, [range, queue, cur]);

  const close = useCallback(() => {
    if (dirty) onDone();
    onClose();
  }, [dirty, onDone, onClose]);

  /* ------------------------------ 打标操作 ------------------------------ */

  const applyRating = useCallback(
    async (rating: number) => {
      const targets = targetIds();
      if (!targets.length || busy) return;
      const set = new Set(targets);
      setQueue((q) => q.map((it) => (set.has(it.id) ? { ...it, rating } : it)));
      setDirty(true);
      setBusy(true);
      try {
        await api.bulkMetadata({ ids: targets, rating });
      } catch (err) {
        onToast((err as Error).message, 'error');
        reload();
      } finally {
        setBusy(false);
      }
    },
    [targetIds, busy, onToast, reload]
  );

  const applyColor = useCallback(
    async (color: string) => {
      const targets = targetIds();
      if (!targets.length || busy) return;
      const set = new Set(targets);
      setQueue((q) => q.map((it) => (set.has(it.id) ? { ...it, colorLabel: color } : it)));
      setDirty(true);
      setBusy(true);
      try {
        await api.bulkMetadata({ ids: targets, colorLabel: color });
      } catch (err) {
        onToast((err as Error).message, 'error');
        reload();
      } finally {
        setBusy(false);
      }
    },
    [targetIds, busy, onToast, reload]
  );

  const toggleFav = useCallback(async () => {
    const targets = targetIds();
    if (!targets.length || busy) return;
    const set = new Set(targets);
    const allFav = targets.every((id) => queue.find((it) => it.id === id)?.favorite);
    const favorite = !allFav;
    setQueue((q) => q.map((it) => (set.has(it.id) ? { ...it, favorite } : it)));
    setDirty(true);
    setBusy(true);
    try {
      await api.bulkMetadata({ ids: targets, favorite });
    } catch (err) {
      onToast((err as Error).message, 'error');
      reload();
    } finally {
      setBusy(false);
    }
  }, [targetIds, busy, queue, onToast, reload]);

  /** 当前张还没打过分：就地调离线打分（#5），再拉一次 DTO 拿 pick */
  const scoreCur = useCallback(async () => {
    if (!item || scoring) return;
    setScoring(true);
    try {
      await api.scoreRun({ ids: [item.id] });
      const r = await api.imagesByIds([item.id]);
      const fresh = r.items[0];
      if (fresh) setQueue((q) => q.map((x) => (x.id === item.id ? { ...x, pick: fresh.pick ?? x.pick } : x)));
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setScoring(false);
    }
  }, [item, scoring, onToast]);

  /** 表情维度：对当前图运行人脸模型（装好模型后当场检出脸/眼点/表情），再重算离线分 */
  const runFaceCur = useCallback(async () => {
    if (!item || faceBusy) return;
    setFaceBusy(true);
    try {
      const r = await api.scanFacesForImages([item.id]);
      await api.scoreRun({ ids: [item.id], limit: 1 });
      const fresh = (await api.imagesByIds([item.id])).items[0];
      if (fresh) setQueue((q) => q.map((x) => (x.id === item.id ? { ...fresh } : x)));
      const found = r.inserted + r.updated;
      onToast(found ? '人脸模型已运行，表情分已更新' : '已运行人脸模型，这张未检出可用人脸');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setFaceBusy(false);
    }
  }, [item, faceBusy, onToast]);

  /** 准备与交付：给本批（整条队列）离线打分 */
  const scoreBatch = useCallback(async () => {
    if (!queue.length || batchBusy) return;
    setBatchBusy('score');
    try {
      let done = 0;
      for (let i = 0; i < queue.length; i += 500) {
        const chunk = queue.slice(i, i + 500).map((it) => it.id);
        const r = await api.scoreRun({ ids: chunk, limit: chunk.length });
        done += r.done;
      }
      const r = await api.imagesByIds(queue.map((it) => it.id));
      if (r.items.length) setQueue(r.items);
      onToast(i18n.t('kCtBatchScoreDone', { p0: done }));
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBatchBusy('');
    }
  }, [queue, batchBusy, onToast]);

  /** 准备与交付：RAW+JPEG 配对（先预演再确认，不自动合并） */
  const pairRaw = useCallback(async () => {
    if (batchBusy) return;
    setBatchBusy('raw');
    try {
      const pre = await api.rawPairAuto(false);
      if (!pre.candidates) {
        onToast(i18n.t('kRawPairNone'));
        return;
      }
      if (!(await confirmDialog(i18n.t('kRawPairConfirm', { p0: pre.candidates, p1: pre.alreadyStacked })))) return;
      const r = await api.rawPairAuto(true);
      onToast(i18n.t('kRawPairDone', { p0: r.applied, p1: r.total }));
      if (r.applied) onDone();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBatchBusy('');
    }
  }, [batchBusy, onToast, onDone]);

  const writeXmp = useCallback(async () => {
    if (writing || !queue.length) return;
    setWriting(true);
    try {
      const r = await api.writeXmp(queue.map((it) => it.id));
      const msg = i18n.t('kCtXmpDone', { p0: r.written, p1: r.failed.length });
      setXmpNote(msg);
      onToast(r.failed.length ? `${msg}：${r.failed[0].error}` : msg, r.failed.length ? 'error' : 'info');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setWriting(false);
    }
  }, [writing, queue, onToast]);

  /* ------------------------------ 切换与拖选 ------------------------------ */

  const go = useCallback(
    (to: number, extend = false) => {
      if (!queue.length) return;
      const next = Math.max(0, Math.min(queue.length - 1, to));
      if (next === cur && !extend) return;
      setCur(next);
      if (extend) {
        const a = anchorRef.current ?? cur;
        if (next === a) setRange(null);
        else setRange([Math.min(a, next), Math.max(a, next)]);
      } else {
        anchorRef.current = next;
        setRange(null);
      }
    },
    [queue.length, cur]
  );

  const onThumbDown = (e: React.PointerEvent, i: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    anchorRef.current = i;
    setCur(i);
    setRange(null);
    const move = (ev: PointerEvent) => {
      const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
      const t = el?.closest('[data-idx]') as HTMLElement | null;
      if (!t) return;
      const j = Number(t.dataset.idx);
      if (!Number.isFinite(j)) return;
      const a = anchorRef.current ?? i;
      if (j === a) {
        setRange(null);
        setCur(a);
      } else {
        setRange([Math.min(a, j), Math.max(a, j)]);
        setCur(j);
      }
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // 当前张滚进胶片条可见区域
  useEffect(() => {
    const el = stripRef.current?.querySelector(`[data-idx="${cur}"]`) as HTMLElement | null;
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [cur, queue.length]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
      if (e.key === 'Escape') {
        if (range) {
          setRange(null);
          anchorRef.current = cur;
        } else close();
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        go(cur - 1, e.shiftKey);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        go(cur + 1, e.shiftKey);
      } else if (e.key >= '1' && e.key <= '5') {
        void applyRating(Number(e.key));
      } else if (e.key === '0') {
        void applyRating(0);
      } else if (e.key >= '6' && e.key <= '9') {
        void applyColor(KEY_COLORS[Number(e.key) - 6]);
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        void applyColor('');
      } else if (e.key === 'f' || e.key === 'F') {
        void toggleFav();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [range, cur, close, go, applyRating, applyColor, toggleFav]);

  const inRange = (i: number) => (range ? i >= range[0] && i <= range[1] : i === cur);
  const selCount = range ? range[1] - range[0] + 1 : 1;

  return (
    <div className="cmp-overlay ct-overlay">
      <div className="cmp-head">
        <b>{i18n.t('kCtTitle')}</b>
        <span className="cmp-hint">
          {queue.length
            ? `${cur + 1} / ${queue.length}`
            : loaded
              ? loadErr || i18n.t('kCullingEmpty')
              : i18n.t('kCtLoading')}
          {selCount > 1 ? ` · ${i18n.t('kCtMulti', { p0: selCount })}` : ''}
          {xmpNote ? ` · ${xmpNote}` : ''}
        </span>
        <div className="cmp-actions">
          {desktop && (
            <>
              <button className="btn sm" disabled={!item} title={i18n.t('kCtOpenApp', { p0: 'Photoshop' })} onClick={() => void openExternal('photoshop')}>PS</button>
              <button className="btn sm" disabled={!item} title={i18n.t('kCtOpenApp', { p0: 'Lightroom' })} onClick={() => void openExternal('lightroom')}>Lightroom</button>
              <button className="btn sm" disabled={!item} title={i18n.t('kCtReveal')} onClick={() => void openExternal('reveal')}>Finder / Explorer</button>
            </>
          )}
          <button className="btn sm primary" onClick={() => void writeXmp()} disabled={writing || !queue.length} title={i18n.t('kCtXmpTip')}>
            {writing ? i18n.t('kCtXmpWriting') : i18n.t('kCtXmp')}
          </button>
          <button className="btn sm danger" onClick={close} title={i18n.t('kCtClose')}>
            <IconClose size={13} /> {i18n.t('kCtClose')}
          </button>
        </div>
      </div>

      <div className="ct-body">
        <div className="ct-stage">
          {item ? (
            <img src={imgSrc(item)} alt={item.title} draggable={false} />
          ) : (
            <span className="ct-loading">
              {loaded ? loadErr || i18n.t('kCullingEmpty') : i18n.t('kCtLoading')}
            </span>
          )}
          {item?.pick?.recommend && <span className="pp-badge ct-rec-badge">{i18n.t('kPickBadge')}</span>}
        </div>

        <aside className="ct-side">
          {item && (
            <>
              <div className="ct-title">
                <b title={item.title}>{item.title}</b>
                <span>
                  {item.width}×{item.height}
                </span>
              </div>

              <div className="ct-sec">
                <div className="ct-sec-head">
                  <span>{i18n.t('kCtAiTitle')}</span>
                  {!item.pick && (
                    <button className="btn sm" onClick={() => void scoreCur()} disabled={scoring}>
                      {scoring ? i18n.t('kCtScoring') : i18n.t('kCtScoreBtn')}
                    </button>
                  )}
                </div>
                {item.pick ? (
                  <>
                    <ScoreBar label={i18n.t('kCtSharp')} v={item.pick.sharpness} />
                    <ScoreBar label={i18n.t('kCtExposure')} v={item.pick.exposure} />
                    <ScoreBar label={i18n.t('kCtComp')} v={item.pick.composition} />
                    <ScoreBar label={i18n.t('kCtExpr')} v={item.pick.expression} />
                    {item.pick.expression < 0 ? (
                      <div className="ct-expr-hint">
                        <span>{i18n.t('kCtExprMissing')}</span>
                        <button className="btn sm" disabled={faceBusy} onClick={() => void runFaceCur()}>
                          {faceBusy ? i18n.t('kCtFaceRunning') : i18n.t('kCtRunFace')}
                        </button>
                      </div>
                    ) : (
                      <button className="btn sm ct-recalc" disabled={faceBusy} onClick={() => void runFaceCur()} title={i18n.t('kCtRecalcTip')}>
                        {faceBusy ? i18n.t('kCtFaceRunning') : i18n.t('kCtRecalc')}
                      </button>
                    )}
                    <div className="ct-overall">
                      <span>{i18n.t('kCtOverall')}</span>
                      <b>{Math.round(item.pick.overall)}</b>
                      {item.pick.recommend && <span className="ct-rec">{i18n.t('kPickBadge')}</span>}
                      {item.pick.detail && <em>{item.pick.detail}</em>}
                    </div>
                  </>
                ) : (
                  <div className="ct-empty">{i18n.t('kCtNoScore')}</div>
                )}
              </div>

              <div className="ct-sec">
                <div className="ct-sec-head">
                  <span>{i18n.t('kCtRating')}</span>
                </div>
                <div className="ct-stars">
                  {[1, 2, 3, 4, 5].map((n) => (
                    <button
                      key={n}
                      className={`ct-star${item.rating >= n ? ' on' : ''}`}
                      onClick={() => {
                        const targets = new Set(targetIds());
                        const allN = queue.filter((it) => targets.has(it.id)).every((it) => it.rating === n);
                        void applyRating(allN ? 0 : n);
                      }}
                      title={`${n} ★`}
                    >
                      <IconStar size={18} filled={item.rating >= n} />
                    </button>
                  ))}
                </div>
              </div>

              <div className="ct-sec">
                <div className="ct-sec-head">
                  <span>{i18n.t('kCtColor')}</span>
                </div>
                <div className="ct-colors">
                  {COLORS.map((c) => (
                    <button
                      key={c.key}
                      className={`ct-color${item.colorLabel === c.key ? ' on' : ''}`}
                      style={{ background: c.hex }}
                      onClick={() => void applyColor(item.colorLabel === c.key ? '' : c.key)}
                      title={i18n.t(COLOR_LABEL_KEY[c.key])}
                    />
                  ))}
                  <button className="btn sm" onClick={() => void applyColor('')} title={i18n.t('kCtClearTip')}>
                    {i18n.t('kCtClear')}
                  </button>
                </div>
              </div>

              <div className="ct-sec">
                <button className={`btn sm${item.favorite ? ' primary' : ''}`} onClick={() => void toggleFav()}>
                  <IconHeart size={14} filled={item.favorite} /> {i18n.t('kCtFav')}
                </button>
              </div>

              <div className="ct-keys">{i18n.t('kCtKeys')}</div>
            </>
          )}

          <div className="ct-sec ct-deliver">
            <div className="ct-sec-head">
              <span>{i18n.t('kCullingPrepare')}</span>
            </div>
            <div className="ct-deliver-btns">
              <button className="btn sm" disabled={!queue.length || !!batchBusy} onClick={() => void scoreBatch()}>
                <IconWand size={13} /> {batchBusy === 'score' ? i18n.t('kPickRunning') : i18n.t('kCtBatchScore')}
              </button>
              <button className="btn sm" disabled={!!batchBusy} onClick={() => void pairRaw()} title={i18n.t('kCullingRawDesc')}>
                {batchBusy === 'raw' ? i18n.t('k8b5015f0') : i18n.t('kRawPairBtn')}
              </button>
              <button
                className="btn sm"
                disabled={!item}
                title={i18n.t('kCullingExifDesc')}
                onClick={() => {
                  const targets = targetIds();
                  if (!targets.length) return;
                  onClose();
                  onExifShift(targets);
                }}
              >
                {i18n.t('kExifShiftEntry')}
              </button>
            </div>
            <div className="hint">{i18n.t('kCtDeliverHint')}</div>
          </div>
        </aside>
      </div>

      <div className="ct-strip" ref={stripRef}>
        {queue.map((it, i) => (
          <button
            key={it.id}
            data-idx={i}
            className={`ct-thumb${i === cur ? ' cur' : ''}${inRange(i) ? ' sel' : ''}${it.favorite ? ' fav' : ''}`}
            onPointerDown={(e) => onThumbDown(e, i)}
            title={it.title}
          >
            <img src={it.thumbUrl} alt="" draggable={false} />
            {it.colorLabel && <span className="ct-label-bar" style={{ background: colorHex(it.colorLabel) }} />}
            {it.pick?.recommend && <span className="ct-dot" title={i18n.t('kPickBadge')} />}
            {it.rating > 0 && <span className="ct-stars-mini">{'★'.repeat(it.rating)}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}