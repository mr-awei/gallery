import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, quiet } from '../api';
import { confirmDialog } from '../components/Dialogs';
import { IconEye, IconHeart, IconImages, IconStar, IconWand } from '../components/Icons';
import i18n from '../i18n';
import type { ImageItem } from '../types';

interface Props {
  selected: Set<number>;
  items: ImageItem[];
  onOpenTable: (ids: number[]) => void;
  onOpenDeck: (ids: number[]) => void;
  onOpenPro: (ids: number[]) => void;
  onExifShift: (ids: number[]) => void;
  onPickFromGallery: () => void;
  onPickFromFavorites: () => void;
  onToast: (msg: string, kind?: 'info' | 'error') => void;
  onLibraryChanged: () => void;
}

type ScoreInfo = { total: number; scored: number; recommend: number; unscored: number };

/** 选片工作流唯一入口；图库只负责浏览和建立选区。 */
export default function Culling({
  selected,
  items,
  onOpenTable,
  onOpenDeck,
  onOpenPro,
  onExifShift,
  onPickFromGallery,
  onPickFromFavorites,
  onToast,
  onLibraryChanged,
}: Props) {
  const selectedIds = useMemo(() => [...selected], [selected]);
  const loadedIds = useMemo(() => items.map((it) => it.id), [items]);
  // 默认不替用户选范围：没在图库勾选时保持「未选择」，绝不悄悄拿当前已加载的一页当范围
  const [scope, setScope] = useState<'selected' | 'loaded' | null>(selected.size ? 'selected' : null);
  const [busy, setBusy] = useState('');
  const [progress, setProgress] = useState('');
  const [scoreInfo, setScoreInfo] = useState<ScoreInfo | null>(null);
  const ids = scope === 'selected' ? selectedIds : scope === 'loaded' ? loadedIds : [];

  const loadScoreInfo = useCallback(() => {
    api.scoreStats().then(setScoreInfo).catch(quiet);
  }, []);
  useEffect(loadScoreInfo, [loadScoreInfo]);

  const score = async (all = false) => {
    if (busy || (!all && !ids.length)) return;
    setBusy(all ? 'score-all' : 'score');
    let done = 0;
    let skipped = 0;
    try {
      if (all) {
        for (;;) {
          const r = await api.scoreRun({ limit: 40 });
          done += r.done;
          skipped += r.skipped;
          setProgress(i18n.t('kPickProgress', { p0: done + skipped, p1: r.remain }));
          if (!r.remain || (!r.done && !r.skipped)) break;
        }
      } else {
        // by-ids 与打分SQL都用 500 一批，避免大选区被截断或超过 SQLite 参数上限
        for (let i = 0; i < ids.length; i += 500) {
          const chunk = ids.slice(i, i + 500);
          const r = await api.scoreRun({ ids: chunk, limit: chunk.length });
          done += r.done;
          skipped += r.skipped;
          setProgress(i18n.t('kPickProgress', { p0: done + skipped, p1: ids.length - done - skipped }));
        }
      }
      onToast(i18n.t('kPickDone', { p0: done, p1: skipped }));
      loadScoreInfo();
      onLibraryChanged();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusy('');
      setProgress('');
    }
  };

  const pairRaw = async () => {
    if (busy) return;
    setBusy('raw');
    try {
      const pre = await api.rawPairAuto(false);
      if (!pre.candidates) return onToast(i18n.t('kRawPairNone'));
      if (!(await confirmDialog(i18n.t('kRawPairConfirm', { p0: pre.candidates, p1: pre.alreadyStacked })))) return;
      const r = await api.rawPairAuto(true);
      onToast(i18n.t('kRawPairDone', { p0: r.applied, p1: r.total }));
      if (r.applied) onLibraryChanged();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="culling-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">{i18n.t('kCtTitle')}</h1>
          <div className="page-sub">{i18n.t('kCullingSub')}</div>
        </div>
        <div className="culling-head-actions">
          <button className="btn" onClick={onPickFromGallery} title={i18n.t('kCullPickModeHint')}><IconImages /> {i18n.t('kCullingPick')}</button>
          <button className="btn" onClick={onPickFromFavorites} title={i18n.t('kCullPickModeHint')}><IconHeart /> {i18n.t('kCullingFavorites')}</button>
        </div>
      </div>

      <div className={`culling-scope${scope === null ? ' no-scope' : ''}`} aria-label={i18n.t('kCullingScope')}>
        <span>{i18n.t('kCullingScope')}</span>
        <button className={`btn sm${scope === 'selected' ? ' primary' : ''}`} disabled={!selectedIds.length} onClick={() => setScope('selected')}>
          {i18n.t('kCullingSelected', { p0: selectedIds.length })}
        </button>
        <button className={`btn sm${scope === 'loaded' ? ' primary' : ''}`} disabled={!loadedIds.length} onClick={() => setScope('loaded')}>
          {i18n.t('kCullingLoaded', { p0: loadedIds.length })}
        </button>
        <span className="hint">
          {scope === null ? i18n.t('kCullingNoScope', { p0: loadedIds.length }) : ids.length ? i18n.t('kCullingWorking', { p0: ids.length }) : i18n.t('kCullingEmpty')}
        </span>
      </div>

      <section className="culling-section">
        <h2 className="section-title">{i18n.t('kCullingWorkflow')}</h2>
        <div className="culling-grid">
          <article className="card culling-card">
            <div className="culling-card-icon"><IconStar size={20} /></div>
            <h3>{i18n.t('kCtTitle')}</h3>
            <p>{i18n.t('kCullingTableDesc')}</p>
            <button className="btn primary" disabled={!ids.length || !!busy} onClick={() => onOpenTable(ids)}>{i18n.t('kCullingStart')}</button>
          </article>
          <article className="card culling-card">
            <div className="culling-card-icon"><IconEye size={20} /></div>
            <h3>{i18n.t('kProTitle')}</h3>
            <p>{i18n.t('kCullingProDesc')}</p>
            <button className="btn" disabled={ids.length < 2 || !!busy} onClick={() => onOpenPro(ids)}>{i18n.t('kCullingCompare')}</button>
          </article>
          <article className="card culling-card">
            <div className="culling-card-icon"><IconHeart size={20} /></div>
            <h3>{i18n.t('kCullTitle')}</h3>
            <p>{i18n.t('kCullingDeckDesc')}</p>
            <button className="btn" disabled={!ids.length || !!busy} onClick={() => onOpenDeck(ids)}>{i18n.t('kCullingDeckStart')}</button>
          </article>
        </div>
      </section>

      <section className="culling-section">
        <h2 className="section-title">{i18n.t('kCullingPrepare')}</h2>
        <div className="hint culling-prepare-hint">{i18n.t('kCullingPrepareHint')}</div>
        <div className="card culling-tools">
          <div className="culling-tool">
            <div><b>{i18n.t('kPickBtn')}</b><p>{i18n.t('kCullingScoreDesc')}</p></div>
            <button className="btn" disabled={!ids.length || !!busy} onClick={() => void score()}><IconWand /> {busy === 'score' ? i18n.t('kPickRunning') : i18n.t('kCullingScoreScope')}</button>
          </div>
          <div className="culling-tool">
            <div><b>{i18n.t('kRawPairBtn')}</b><p>{i18n.t('kCullingRawDesc')}</p></div>
            <button className="btn" disabled={!!busy} onClick={() => void pairRaw()}><IconWand /> {busy === 'raw' ? i18n.t('k8b5015f0') : i18n.t('kRawPairBtn')}</button>
          </div>
          <div className="culling-tool">
            <div><b>{i18n.t('kExifShiftEntry')}</b><p>{i18n.t('kCullingExifDesc')}</p></div>
            <button className="btn" disabled={!selectedIds.length || !!busy} title={!selectedIds.length ? i18n.t('kCullingExifNeed') : undefined} onClick={() => onExifShift(selectedIds)}>{i18n.t('kExifShiftEntry')}</button>
          </div>
        </div>
        <div className="culling-delivery">
          <span>{i18n.t('kCullingDelivery')}</span>
          <button className="btn sm" disabled={!!busy} onClick={() => void score(true)}>{busy === 'score-all' ? i18n.t('kPickRunning') : i18n.t('kCullingScoreAll')}</button>
          <span className="hint">{scoreInfo ? i18n.t('kCullingScoreStats', { p0: scoreInfo.scored, p1: scoreInfo.total, p2: scoreInfo.recommend }) : ''}</span>
        </div>
        {progress && <div className="job-banner"><span className="spin" /><span>{progress}</span></div>}
      </section>
    </div>
  );
}
