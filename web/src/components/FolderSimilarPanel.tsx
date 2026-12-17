/**
 * 相似文件夹智能合并（#4）——只出建议卡片，每一条都要用户手动点「合并」并二次确认。
 *
 * 放到整理页底部：扫描/整理时顺手看一眼「这两个夹是不是同一批图」。
 * 合并动作只改库内归属（图片关联并入目标夹、源夹删除），不动图片文件、不动磁盘目录。
 */
import { useCallback, useEffect, useState } from 'react';
import { api, quiet } from '../api';
import { confirmDialog } from './Dialogs';
import { IconRefresh } from './Icons';
import type { FolderSimilarCandidate } from '../types';
import i18n from '../i18n';

interface Props {
  onToast: (msg: string, kind?: 'info' | 'error') => void;
  onLibraryChanged: () => void;
}

function Cover({ id }: { id: number | null }) {
  if (!id) return <span className="fs-cover fs-cover-empty" aria-hidden="true" />;
  return <img className="fs-cover" src={`/api/images/${id}/thumb`} alt="" draggable={false} loading="lazy" />;
}

export default function FolderSimilarPanel({ onToast, onLibraryChanged }: Props) {
  const [candidates, setCandidates] = useState<FolderSimilarCandidate[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [hidden, setHidden] = useState<Set<string>>(new Set());

  const load = useCallback(() => {
    setLoading(true);
    api
      .folderSimilar({ limit: 20 })
      .then((r) => setCandidates(r.candidates))
      .catch((err: Error) => onToast(err.message, 'error'))
      .finally(() => setLoading(false));
  }, [onToast]);

  useEffect(() => {
    api
      .folderSimilar({ limit: 20 })
      .then((r) => setCandidates(r.candidates))
      .catch(quiet);
  }, []);

  const pairKey = (c: FolderSimilarCandidate) => `${c.aId}:${c.bId}`;

  /** 把 source 并入 target（用户已确认） */
  const merge = async (c: FolderSimilarCandidate, targetId: number) => {
    const sourceId = targetId === c.aId ? c.bId : c.aId;
    const srcName = targetId === c.aId ? c.bName : c.aName;
    const dstName = targetId === c.aId ? c.aName : c.bName;
    const srcCount = targetId === c.aId ? c.bCount : c.aCount;
    const ok = await confirmDialog(i18n.t('kFsConfirm', { p0: srcName, p1: srcCount, p2: dstName }));
    if (!ok) return;
    const key = pairKey(c);
    setBusy(key);
    try {
      const r = await api.folderMerge(targetId, [sourceId]);
      onToast(i18n.t('kFsMerged', { p0: srcName, p1: dstName, p2: r.movedImages }));
      setCandidates((list) => (list ? list.filter((x) => pairKey(x) !== key) : list));
      onLibraryChanged();
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setBusy('');
    }
  };

  const visible = (candidates || []).filter((c) => !hidden.has(pairKey(c)));

  return (
    <div className="card fs-card">
      <div className="fs-head">
        <h4 className="section-title" style={{ margin: 0 }}>
          {i18n.t('kFsTitle')}
        </h4>
        <button className="btn sm" onClick={load} disabled={loading}>
          <IconRefresh size={13} /> {loading ? i18n.t('kFsScanning') : i18n.t('kFsRescan')}
        </button>
      </div>
      <div className="hint" style={{ marginBottom: 10 }}>
        {i18n.t('kFsHint')}
      </div>

      {candidates !== null && visible.length === 0 && <div className="fs-empty">{i18n.t('kFsNone')}</div>}

      {visible.map((c) => {
        const pct = Math.round(c.score * 100);
        const merging = busy === pairKey(c);
        return (
          <div className="fs-item" key={pairKey(c)}>
            <div className="fs-side">
              <Cover id={c.aCover} />
              <div className="fs-meta">
                <b title={c.aName}>{c.aName}</b>
                <span>
                  {i18n.t('kFsCount', { p0: c.aCount })}
                  {c.suggestedTarget === c.aId ? ` · ${i18n.t('kFsSuggested')}` : ''}
                </span>
              </div>
            </div>

            <div className="fs-mid" title={i18n.t('kFsScoreTip', { p0: pct, p1: c.ratio > 0 ? Math.round(c.ratio * 100) : 0, p2: c.shared })}>
              <span className="fs-score">{pct}%</span>
              <span className="fs-reason">
                {c.reason === 'name' ? i18n.t('kFsReasonName') : i18n.t('kFsReasonPhash', { p0: Math.round(c.ratio * 100) })}
              </span>
            </div>

            <div className="fs-side fs-side-r">
              <div className="fs-meta">
                <b title={c.bName}>{c.bName}</b>
                <span>
                  {i18n.t('kFsCount', { p0: c.bCount })}
                  {c.suggestedTarget === c.bId ? ` · ${i18n.t('kFsSuggested')}` : ''}
                </span>
              </div>
              <Cover id={c.bCover} />
            </div>

            <div className="fs-acts">
              <button
                className={`btn sm${c.suggestedTarget === c.aId ? ' primary' : ''}`}
                disabled={merging}
                onClick={() => void merge(c, c.aId)}
                title={i18n.t('kFsMergeToTip', { p0: c.aName, p1: c.bName })}
              >
                {i18n.t('kFsMergeTo', { p0: c.aName })}
              </button>
              <button
                className={`btn sm${c.suggestedTarget === c.bId ? ' primary' : ''}`}
                disabled={merging}
                onClick={() => void merge(c, c.bId)}
                title={i18n.t('kFsMergeToTip', { p0: c.bName, p1: c.aName })}
              >
                {i18n.t('kFsMergeTo', { p0: c.bName })}
              </button>
              <button
                className="btn sm"
                disabled={merging}
                onClick={() => setHidden((s) => new Set(s).add(pairKey(c)))}
                title={i18n.t('kFsIgnoreTip')}
              >
                {i18n.t('kFsIgnore')}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}