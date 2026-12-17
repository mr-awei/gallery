/**
 * 去留（探探式滑卡）：近全屏逐张过，右滑/→ 留进精选，左滑/← 进回收站（可恢复），↓ 跳过。
 * 决策先播飞出动画、再落库；失败时原卡回位，不用动画伪装成功。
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

type Decision = 'keep' | 'drop' | 'skip';
type Pose = { x: number; y: number };
const ZERO: Pose = { x: 0, y: 0 };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default function CullDeck({ ids, onClose, onDone, onToast }: Props) {
  const [queue, setQueue] = useState<ImageItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadErr, setLoadErr] = useState('');
  const [index, setIndex] = useState(0);
  const [kept, setKept] = useState(0);
  const [dropped, setDropped] = useState(0);
  const [keptIds, setKeptIds] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [pose, setPose] = useState<Pose>(ZERO);
  const [dragging, setDragging] = useState(false);
  const [flying, setFlying] = useState<Decision | null>(null);
  const dragRef = useRef({ x: 0, y: 0, lastX: 0, lastT: 0, vx: 0, active: false });
  const [writingXmp, setWritingXmp] = useState(false);
  const [xmpNote, setXmpNote] = useState('');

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

  const item = queue[index];
  const finished = queue.length > 0 && index >= queue.length;

  const decide = useCallback(
    async (kind: Decision, velocity = 0) => {
      if (!item || busy) return;
      setBusy(true);
      setDragging(false);
      dragRef.current.active = false;
      const direction = kind === 'drop' ? -1 : 1;
      const distance = Math.max(window.innerWidth, 1100) * 1.25;
      setFlying(kind);
      setPose(
        kind === 'skip'
          ? { x: pose.x * 0.25, y: Math.max(window.innerHeight, 800) }
          : { x: direction * Math.max(distance, Math.abs(pose.x) + Math.abs(velocity) * 180), y: pose.y - 36 }
      );
      try {
        const operation = kind === 'keep' ? api.patch(item.id, { favorite: true }) : kind === 'drop' ? api.remove(item.id) : Promise.resolve(null);
        await Promise.all([operation, wait(280)]);
        if (kind === 'keep') {
          setKept((n) => n + 1);
          setKeptIds((list) => [...list, item.id]);
        } else if (kind === 'drop') setDropped((n) => n + 1);
        setIndex((i) => i + 1);
        setPose(ZERO);
        setFlying(null);
      } catch (err) {
        setPose(ZERO);
        setFlying(null);
        onToast((err as Error).message, 'error');
      } finally {
        setBusy(false);
      }
    },
    [item, busy, onToast, pose]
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

  const resetDrag = () => {
    dragRef.current.active = false;
    setDragging(false);
    setPose(ZERO);
  };
  const strength = Math.min(1, Math.abs(pose.x) / 120);
  const rotation = flying ? (flying === 'drop' ? -24 : flying === 'keep' ? 24 : 0) : pose.x / 32;

  return (
    <div className="modal-backdrop cull-backdrop" style={{ zIndex: 120 }}>
      <div className="modal-card cull-modal">
        <div className="modal-head cull-head">
          <strong>{i18n.t('kCullTitle')}</strong>
          <span className="cull-progress">
            {queue.length ? `${Math.min(index + 1, queue.length)} / ${queue.length}` : ''}
            {` · ${i18n.t('kCullKept')} ${kept} · ${i18n.t('kCullDropped')} ${dropped}`}
          </span>
          <button className="btn icon" onClick={close} aria-label={i18n.t('kCullClose')}>
            <IconClose />
          </button>
        </div>

        <div className="cull-stage">
          {!loaded && !queue.length && <span className="cull-muted">{i18n.t('kCullLoading')}</span>}
          {loaded && !queue.length && (
            <div className="cull-finished">
              <div style={{ fontSize: 15 }}>{loadErr || i18n.t('kCullingEmpty')}</div>
              <button className="btn" onClick={close}>{i18n.t('kCullClose')}</button>
            </div>
          )}
          {finished && (
            <div className="cull-finished">
              <div style={{ fontSize: 18 }}>{i18n.t('kCullFinished', { p0: kept, p1: dropped })}</div>
              <button className="btn primary" onClick={writeXmp} disabled={writingXmp || !keptIds.length}>
                {writingXmp ? i18n.t('kCullXmpWriting') : i18n.t('kCullXmp')}
              </button>
              {xmpNote && <span className="cull-muted">{xmpNote}</span>}
              <button className="btn" onClick={close}>{i18n.t('kCullClose')}</button>
            </div>
          )}
          {item && !finished && (
            <>
              {queue[index + 1] && (
                <div
                  className="cull-card cull-next"
                  style={{ transform: `scale(${0.94 + strength * 0.06}) translateY(${10 - strength * 10}px)`, opacity: 0.55 + strength * 0.45 }}
                >
                  <img src={`/api/images/${queue[index + 1].id}/preview`} alt="" draggable={false} />
                </div>
              )}
              <div
                key={item.id}
                className={`cull-card cull-current${dragging ? ' dragging' : ''}${flying ? ' flying' : ''}`}
                style={{ transform: `translate3d(${pose.x}px, ${pose.y}px, 0) rotate(${rotation}deg)` }}
                onPointerDown={(e) => {
                  if (busy || e.button !== 0) return;
                  const now = performance.now();
                  dragRef.current = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastT: now, vx: 0, active: true };
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setFlying(null);
                  setDragging(true);
                }}
                onPointerMove={(e) => {
                  const d = dragRef.current;
                  if (!d.active) return;
                  const now = performance.now();
                  const dt = Math.max(8, now - d.lastT);
                  d.vx = d.vx * 0.65 + ((e.clientX - d.lastX) / dt) * 0.35;
                  d.lastX = e.clientX;
                  d.lastT = now;
                  setPose({ x: e.clientX - d.x, y: (e.clientY - d.y) * 0.72 });
                }}
                onPointerUp={(e) => {
                  const d = dragRef.current;
                  if (!d.active) return;
                  d.active = false;
                  setDragging(false);
                  const dx = e.clientX - d.x;
                  const velocity = performance.now() - d.lastT > 90 ? 0 : d.vx;
                  if (dx > 110 || (dx > 36 && velocity > 0.65)) void decide('keep', velocity);
                  else if (dx < -110 || (dx < -36 && velocity < -0.65)) void decide('drop', velocity);
                  else setPose(ZERO);
                }}
                onPointerCancel={resetDrag}
              >
                <img src={`/api/images/${item.id}/preview`} alt={item.title || ''} draggable={false} />
                <span className="cull-stamp keep" style={{ opacity: pose.x > 0 ? strength : 0 }}>{i18n.t('kCullKeep')}</span>
                <span className="cull-stamp drop" style={{ opacity: pose.x < 0 ? strength : 0 }}>{i18n.t('kCullDrop')}</span>
                <span className="cull-caption">{item.title}</span>
              </div>
            </>
          )}
        </div>

        {!finished && queue.length > 0 && (
          <div className="cull-actions">
            <button className="btn cull-action drop" onClick={() => void decide('drop')} disabled={busy}>
              <IconTrash /> {i18n.t('kCullDrop')}
            </button>
            <button className="btn cull-action" onClick={() => void decide('skip')} disabled={busy}>
              {i18n.t('kCullSkip')}
            </button>
            <button className="btn primary cull-action keep" onClick={() => void decide('keep')} disabled={busy}>
              <IconHeart /> {i18n.t('kCullKeep')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
