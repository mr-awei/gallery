/**
 * 去留（探探式滑卡）：全幅逐张过，右滑/→ 留进精选，左滑/← 进回收站（可恢复），↓ 跳过。
 *
 * 设计取舍：
 * - 决策即时落库（留 = favorite，去 = 应用内回收站），不做「最后统一提交」——
 *   选到一半关窗口不该前功尽弃；回收站可恢复，误滑代价低。
 * - 一次只预取当前 + 下一张，几千张的选区也不会一次性把内存吃满。
 * - 结束后可把结果（评分/色标/标签/备注）一键写进 XMP，Lightroom / C1 直接认。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useEscClose } from '../lib/useEscClose';
import type { ImageItem } from '../types';
import { IconClose, IconHeart, IconTrash } from './Icons';
import i18n from '../i18n';

interface Props {
  ids: number[];
  onClose: () => void;
  onDone: () => void;
  onToast: (msg: string, kind?: 'info' | 'error') => void;
}

export default function CullDeck({ ids, onClose, onDone, onToast }: Props) {
  const [queue, setQueue] = useState<ImageItem[]>([]);
  const [index, setIndex] = useState(0);
  const [kept, setKept] = useState(0);
  const [dropped, setDropped] = useState(0);
  const [keptIds, setKeptIds] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [dragX, setDragX] = useState(0);
  const dragRef = useRef<{ x: number; active: boolean }>({ x: 0, active: false });
  const [writingXmp, setWritingXmp] = useState(false);
  const [xmpNote, setXmpNote] = useState('');

  useEffect(() => {
    let alive = true;
    api
      .imagesByIds(ids)
      .then((r) => {
        if (alive) setQueue(r.items);
      })
      .catch((err: Error) => onToast(err.message, 'error'));
    return () => {
      alive = false;
    };
    // 只在打开时取一次；ids 由父级固定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const item = queue[index];
  const finished = queue.length > 0 && index >= queue.length;

  const decide = useCallback(
    async (kind: 'keep' | 'drop' | 'skip') => {
      if (!item || busy) return;
      setBusy(true);
      try {
        if (kind === 'keep') {
          await api.patch(item.id, { favorite: true });
          setKept((n) => n + 1);
          setKeptIds((list) => [...list, item.id]);
        } else if (kind === 'drop') {
          await api.remove(item.id);
          setDropped((n) => n + 1);
        }
        setIndex((i) => i + 1);
        setDragX(0);
      } catch (err) {
        onToast((err as Error).message, 'error');
      } finally {
        setBusy(false);
      }
    },
    [item, busy, onToast]
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (finished) return;
      if (e.key === 'ArrowRight') void decide('keep');
      else if (e.key === 'ArrowLeft') void decide('drop');
      else if (e.key === 'ArrowDown') void decide('skip');
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [decide, finished]);

  const close = () => {
    if (kept || dropped) onDone();
    onClose();
  };
  useEscClose(close);

  const writeXmp = async () => {
    setWritingXmp(true);
    try {
      const r = await api.writeXmp(keptIds);
      const msg = i18n.t('kCullXmpDone', { p0: r.written, p1: r.failed.length });
      setXmpNote(msg);
      if (r.failed.length) onToast(r.failed[0].error, 'error');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setWritingXmp(false);
    }
  };

  return (
    <div className="modal-backdrop" style={{ zIndex: 120 }}>
      <div
        className="modal-card"
        style={{
          width: 'min(960px, 94vw)',
          height: 'min(760px, 92vh)',
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <div className="modal-head" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <strong>{i18n.t('kCullTitle')}</strong>
          <span style={{ color: 'var(--muted)', fontSize: 13 }}>
            {queue.length ? `${Math.min(index + 1, queue.length)} / ${queue.length}` : ''}
            {` · ${i18n.t('kCullKept')} ${kept} · ${i18n.t('kCullDropped')} ${dropped}`}
          </span>
          <button className="btn icon" onClick={close} aria-label={i18n.t('kCullClose')}>
            <IconClose />
          </button>
        </div>

        <div style={{ flex: 1, position: 'relative', overflow: 'hidden', display: 'grid', placeItems: 'center' }}>
          {!queue.length && <span style={{ color: 'var(--muted)' }}>{i18n.t('kCullLoading')}</span>}
          {finished && (
            <div style={{ textAlign: 'center', display: 'grid', gap: 12, justifyItems: 'center' }}>
              <div style={{ fontSize: 18 }}>{i18n.t('kCullFinished', { p0: kept, p1: dropped })}</div>
              <button className="btn primary" onClick={writeXmp} disabled={writingXmp || !keptIds.length}>
                {writingXmp ? i18n.t('kCullXmpWriting') : i18n.t('kCullXmp')}
              </button>
              {xmpNote && <span style={{ color: 'var(--muted)' }}>{xmpNote}</span>}
              <button className="btn" onClick={close}>
                {i18n.t('kCullClose')}
              </button>
            </div>
          )}
          {item && !finished && (
            <>
              {/* 下一张垫底，当前张滑走后无需等加载 */}
              {queue[index + 1] && (
                <img
                  src={`/api/images/${queue[index + 1].id}/preview`}
                  alt=""
                  draggable={false}
                  style={{ position: 'absolute', maxWidth: '92%', maxHeight: '88%', opacity: 0.6, transform: 'scale(0.96)' }}
                />
              )}
              <img
                src={`/api/images/${item.id}/preview`}
                alt={item.title || ''}
                draggable={false}
                onPointerDown={(e) => {
                  dragRef.current = { x: e.clientX, active: true };
                  (e.target as HTMLElement).setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                  if (dragRef.current.active) setDragX(e.clientX - dragRef.current.x);
                }}
                onPointerUp={(e) => {
                  const dx = e.clientX - dragRef.current.x;
                  dragRef.current.active = false;
                  if (dx > 120) void decide('keep');
                  else if (dx < -120) void decide('drop');
                  else setDragX(0);
                }}
                style={{
                  position: 'absolute',
                  maxWidth: '92%',
                  maxHeight: '88%',
                  cursor: 'grab',
                  touchAction: 'none',
                  transform: `translateX(${dragX}px) rotate(${dragX / 40}deg)`,
                  boxShadow: dragX > 120 ? '0 0 0 4px #30a46c' : dragX < -120 ? '0 0 0 4px #e5484d' : undefined,
                }}
              />
            </>
          )}
        </div>

        {!finished && queue.length > 0 && (
          <div style={{ display: 'flex', justifyContent: 'center', gap: 16, padding: 14 }}>
            <button className="btn" onClick={() => void decide('drop')} disabled={busy} style={{ color: '#e5484d' }}>
              <IconTrash /> {i18n.t('kCullDrop')}
            </button>
            <button className="btn" onClick={() => void decide('skip')} disabled={busy}>
              {i18n.t('kCullSkip')}
            </button>
            <button className="btn primary" onClick={() => void decide('keep')} disabled={busy}>
              <IconHeart /> {i18n.t('kCullKeep')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
