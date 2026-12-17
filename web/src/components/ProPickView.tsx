/**
 * 专业选片（#6）：参考图 + 候选并排，缩放/平移同步；逐张过候选，→ 保留 / ← 淘汰。
 *
 * 设计取舍（ponytail：复用已有能力，不引新模型）：
 * - 并排同步缩放：复用 CompareView 的 view 模型（一份 {s,x,y} 同时喂两侧），滚轮缩放以光标为锚点。
 * - 眼神对焦：人脸框与 SCRFD 左右眼关键点来自本地人脸检测；点人脸框按双眼中点/瞳距放大，
 *   旧数据可用「补算眼位」只刷新当前两张。没有真实关键点时不画估算眼位。
 * - 过曝死白标出：纯前端 canvas 扫像素（R/G/B 均 ≥250 标红半透明），不传图不上服务器，离线可用；
 *   裁到 ≤900px 宽再放大贴回，缩放后仍清晰。
 * - 逐张过：候选队列 = 打开时选中的一批 id；→/K 保留（收藏），←/X/Delete 淘汰（进回收站，可恢复），
 *   ↑↓ 切上一张/下一张，R 把当前候选设为参考图。决策即时落库，中途关闭进度不丢。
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

interface View {
  s: number;
  x: number;
  y: number;
}
interface Face {
  id: number;
  /** 归一化 [x1, y1, x2, y2]，0~1 */
  box: number[];
  /** SCRFD 左右眼归一化坐标；旧数据为空 */
  eyes: number[][];
}

const RESET: View = { s: 1, x: 0, y: 0 };
const MAX_S = 16;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const imgSrc = (it: ImageItem) => it.url || `/api/images/${it.id}/preview`;

/** 过曝死白叠加层：R/G/B 全 ≥250 的像素涂成半透明红，其余透明 */
function ClipCanvas({ src }: { src: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let alive = true;
    const c = ref.current;
    if (c) {
      const ctx = c.getContext('2d');
      ctx?.clearRect(0, 0, c.width, c.height);
    }
    const img = new Image();
    img.onload = () => {
      if (!alive) return;
      const c = ref.current;
      if (!c || !img.naturalWidth || !img.naturalHeight) return;
      try {
        const k = Math.min(1, 900 / img.naturalWidth);
        const w = Math.max(1, Math.round(img.naturalWidth * k));
        const h = Math.max(1, Math.round(img.naturalHeight * k));
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, w, h);
        const d = ctx.getImageData(0, 0, w, h);
        const p = d.data;
        for (let i = 0; i < p.length; i += 4) {
          if (p[i] >= 250 && p[i + 1] >= 250 && p[i + 2] >= 250) {
            p[i] = 255;
            p[i + 1] = 30;
            p[i + 2] = 30;
            p[i + 3] = 150;
          } else {
            p[i + 3] = 0;
          }
        }
        ctx.putImageData(d, 0, 0);
      } catch {
        /* 解码/跨域失败：静默不标，不挡看片 */
      }
    };
    img.src = src;
    return () => {
      alive = false;
    };
  }, [src]);
  return <canvas ref={ref} className="pp-clip" />;
}

interface PaneProps {
  item: ImageItem;
  role: string;
  view: View;
  setView: React.Dispatch<React.SetStateAction<View>>;
  faces: Face[];
  showFaces: boolean;
  showClip: boolean;
  badge?: string;
}

/** 单侧窗格：图片按 contain 居中，叠加过曝层与人脸/眼位框，缩放平移用同一份 view */
function Pane({ item, role, view, setView, faces, showFaces, showClip, badge }: PaneProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ px: number; py: number; x: number; y: number } | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const src = imgSrc(item);
  const iw = nat?.w || item.width || 0;
  const ih = nat?.h || item.height || 0;

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 换图后自然尺寸重新测（item.width/height 可能缺失或旋转过）
  useEffect(() => setNat(null), [item.id]);

  const k = iw > 0 && ih > 0 && size.w > 0 && size.h > 0 ? Math.min(size.w / iw, size.h / ih) : 0;
  const dw = iw * k;
  const dh = ih * k;
  const ox = (size.w - dw) / 2;
  const oy = (size.h - dh) / 2;

  const zoomAt = (px: number, py: number, factor: number) => {
    setView((v) => {
      const s = clamp(v.s * factor, 1, MAX_S);
      if (s === v.s) return v;
      // 光标下的图像点缩放后仍在光标下（bx/ox 是图框在窗格里的偏移）
      const qx = (px - ox - v.x) / v.s;
      const qy = (py - oy - v.y) / v.s;
      return { s, x: px - ox - qx * s, y: py - oy - qy * s };
    });
  };

  const onWheel = (e: React.WheelEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    e.preventDefault();
    zoomAt(e.clientX - rect.left, e.clientY - rect.top, e.deltaY < 0 ? 1.2 : 1 / 1.2);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = { px: e.clientX, py: e.clientY, x: view.x, y: view.y };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    setView((v) => ({ ...v, x: d.x + (e.clientX - d.px), y: d.y + (e.clientY - d.py) }));
  };
  const onPointerUp = () => {
    dragRef.current = null;
  };

  /** 放大到双眼：真实关键点存在时以双眼中点和瞳距计算，否则退到人脸中心。 */
  const zoomToFace = (f: Face) => {
    if (!dw || !dh || !size.w || !size.h) return;
    const [x1, y1, x2, y2] = f.box;
    const hasEyes = f.eyes.length >= 2;
    const ex = hasEyes ? (f.eyes[0][0] + f.eyes[1][0]) / 2 : (x1 + x2) / 2;
    const ey = hasEyes ? (f.eyes[0][1] + f.eyes[1][1]) / 2 : (y1 + y2) / 2;
    const fx = ex * dw;
    const fy = ey * dh;
    const faceW = Math.max(1, (x2 - x1) * dw);
    const eyeDistance = hasEyes ? Math.max(1, Math.hypot((f.eyes[1][0] - f.eyes[0][0]) * dw, (f.eyes[1][1] - f.eyes[0][1]) * dh)) : faceW;
    const s = clamp(hasEyes ? (0.2 * size.w) / eyeDistance : (0.42 * size.w) / faceW, 1.5, MAX_S);
    setView({ s, x: size.w / 2 - ox - fx * s, y: size.h / 2 - oy - fy * s });
  };

  return (
    <div
      className="pp-pane"
      ref={boxRef}
      onWheel={onWheel}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onDoubleClick={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        if (view.s > 1) setView(RESET);
        else zoomAt(e.clientX - rect.left, e.clientY - rect.top, 2);
      }}
    >
      {dw > 0 && dh > 0 && (
        <div
          className="pp-imgbox"
          style={{
            left: ox,
            top: oy,
            width: dw,
            height: dh,
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})`,
          }}
        >
          <img
            src={src}
            alt={item.title}
            draggable={false}
            onLoad={(e) => {
              const el = e.currentTarget;
              if (el.naturalWidth && el.naturalHeight) setNat({ w: el.naturalWidth, h: el.naturalHeight });
            }}
          />
          {showClip && <ClipCanvas src={src} />}
          {showFaces &&
            faces.map((f) => (
              <button
                key={f.id}
                className="pp-face"
                style={{
                  left: `${f.box[0] * 100}%`,
                  top: `${f.box[1] * 100}%`,
                  width: `${(f.box[2] - f.box[0]) * 100}%`,
                  height: `${(f.box[3] - f.box[1]) * 100}%`,
                }}
                title={i18n.t('kProEyeTip')}
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  zoomToFace(f);
                }}
              >
                {f.eyes.slice(0, 2).map((eye, eyeIndex) => (
                  <span
                    key={eyeIndex}
                    className="pp-eye"
                    style={{
                      left: `${((eye[0] - f.box[0]) / Math.max(0.0001, f.box[2] - f.box[0])) * 100}%`,
                      top: `${((eye[1] - f.box[1]) / Math.max(0.0001, f.box[3] - f.box[1])) * 100}%`,
                    }}
                  />
                ))}
              </button>
            ))}
        </div>
      )}
      <span className="pp-role">{role}</span>
      {badge && <span className="pp-badge">{badge}</span>}
      {view.s > 1 && <span className="cmp-zoom">{view.s.toFixed(1)}×</span>}
    </div>
  );
}

export default function ProPickView({ ids, onClose, onDone, onToast }: Props) {
  const [queue, setQueue] = useState<ImageItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadErr, setLoadErr] = useState('');
  const [refIdx, setRefIdx] = useState(0);
  const [candIdx, setCandIdx] = useState(1);
  const [facesMap, setFacesMap] = useState<Record<number, Face[]>>({});
  const [showFaces, setShowFaces] = useState(true);
  const [showClip, setShowClip] = useState(true);
  const [busy, setBusy] = useState(false);
  const [eyeBusy, setEyeBusy] = useState(false);
  const [decided, setDecided] = useState<Record<number, 'keep' | 'drop'>>({});
  const [view, setView] = useState<View>(RESET);

  useEffect(() => {
    let alive = true;
    api
      .imagesByIds(ids)
      .then((r) => {
        if (!alive) return;
        setQueue(r.items);
        setRefIdx(0);
        setCandIdx(r.items.length > 1 ? 1 : 0);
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

  const refItem = queue[refIdx];
  const candItem = queue[candIdx];

  // 懒加载两张可见图的人脸（库里已有的人脸检测结果；没跑过就是空数组）
  useEffect(() => {
    let alive = true;
    for (const it of [refItem, candItem]) {
      if (!it || facesMap[it.id] !== undefined) continue;
      api
        .imageFaces(it.id)
        .then((r) => {
          if (alive)
            setFacesMap((m) => ({
              ...m,
              [it.id]: r.faces.filter((f) => !f.hidden).map((f) => ({ id: f.id, box: f.box, eyes: f.eyes || [] })),
            }));
        })
        .catch(() => {
          if (alive) setFacesMap((m) => ({ ...m, [it.id]: [] }));
        });
    }
    return () => {
      alive = false;
    };
  }, [refItem, candItem, facesMap]);

  const refreshEyes = async () => {
    const refreshIds = [...new Set([refItem?.id, candItem?.id].filter((id): id is number => Number.isInteger(id)))];
    if (!refreshIds.length || eyeBusy) return;
    setEyeBusy(true);
    try {
      // 新接口：没扫过的图会当场检测/入库，已扫过的图刷新眼点与表情；不再只更新旧 face 行
      const r = await api.scanFacesForImages(refreshIds);
      await api.scoreRun({ ids: refreshIds, limit: refreshIds.length }).catch(() => undefined);
      setFacesMap((current) => {
        const next = { ...current };
        for (const id of refreshIds) delete next[id];
        return next;
      });
      const found = r.inserted + r.updated;
      onToast(found ? `人脸模型已运行：检出/更新 ${found} 张人脸，眼点与表情已标出` : '已运行人脸模型，但这两张未检出可用人脸');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setEyeBusy(false);
    }
  };

  const step = useCallback(
    (from: number, dir: 1 | -1, skipId?: number, skipKind?: 'keep' | 'drop') => {
      const n = queue.length;
      for (let k = 1; k <= n; k++) {
        const i = (((from + dir * k) % n) + n) % n;
        if (i === refIdx) continue;
        const id = queue[i].id;
        const d = id === skipId ? skipKind : decided[id];
        if (d === 'drop') continue;
        setCandIdx(i);
        return;
      }
    },
    [queue, refIdx, decided]
  );

  const decide = useCallback(
    async (kind: 'keep' | 'drop') => {
      if (!candItem || busy) return;
      setBusy(true);
      try {
        if (kind === 'keep') await api.patch(candItem.id, { favorite: true });
        else await api.remove(candItem.id);
        setDecided((d) => ({ ...d, [candItem.id]: kind }));
        step(candIdx, 1, candItem.id, kind);
      } catch (err) {
        onToast((err as Error).message, 'error');
      } finally {
        setBusy(false);
      }
    },
    [candItem, busy, candIdx, step, onToast]
  );

  const setAsRef = useCallback(() => {
    if (!candItem) return;
    const oldCand = candIdx;
    setRefIdx(oldCand);
    // 新参考就是刚才的候选：下一张候选从它后面找（不排除旧参考，方便回看）
    const n = queue.length;
    for (let k = 1; k <= n; k++) {
      const i = (oldCand + k) % n;
      if (i !== oldCand && decided[queue[i].id] !== 'drop') {
        setCandIdx(i);
        break;
      }
    }
    setView(RESET);
  }, [candItem, candIdx, queue, decided]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
      switch (e.key) {
        case 'ArrowRight':
        case 'Enter':
        case 'k':
        case 'K':
          void decide('keep');
          break;
        case 'ArrowLeft':
        case 'Backspace':
        case 'Delete':
        case 'x':
        case 'X':
          void decide('drop');
          break;
        case 'ArrowDown':
        case 'j':
        case 'J':
          step(candIdx, 1);
          break;
        case 'ArrowUp':
        case 'i':
        case 'I':
          step(candIdx, -1);
          break;
        case 'r':
        case 'R':
          setAsRef();
          break;
        case '0':
          setView(RESET);
          break;
        default:
          return;
      }
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [decide, step, candIdx, setAsRef]);

  const keepCount = Object.values(decided).filter((v) => v === 'keep').length;
  const dropCount = Object.values(decided).filter((v) => v === 'drop').length;

  const close = () => {
    if (keepCount || dropCount) onDone();
    onClose();
  };
  useEscClose(close);

  if (!queue.length) {
    return (
      <div className="cmp-overlay">
        <div className="cmp-head">
          <b>{i18n.t('kProTitle')}</b>
          <span className="cmp-hint">
            {loaded ? loadErr || i18n.t('kCullingEmpty') : i18n.t('kProLoading')}
          </span>
          <div className="cmp-actions">
            <button className="btn sm" onClick={close}>
              {i18n.t('kProClose')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (queue.length < 2) {
    return (
      <div className="cmp-overlay">
        <div className="cmp-head">
          <b>{i18n.t('kProTitle')}</b>
          <span className="cmp-hint">{i18n.t('kProSingle')}</span>
          <div className="cmp-actions">
            <button className="btn sm" onClick={close}>
              {i18n.t('kProClose')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const candFaces = candItem ? facesMap[candItem.id] : undefined;
  const refFaces = refItem ? (facesMap[refItem.id] ?? []) : [];
  const candBadge = candItem ? decided[candItem.id] : undefined;
  const needsEyes = [...refFaces, ...(candFaces ?? [])].some((f) => f.eyes.length < 2);
  const noFaces = candFaces !== undefined && refFaces.length === 0 && candFaces.length === 0;

  return (
    <div className="cmp-overlay pp-overlay" onDoubleClick={(e) => e.stopPropagation()}>
      <div className="cmp-head">
        <b>{i18n.t('kProTitle')}</b>
        <span className="cmp-hint">
          {i18n.t('kProCounter', { p0: candIdx + 1, p1: queue.length })}
          {` · ${i18n.t('kProKept', { p0: keepCount })} · ${i18n.t('kProDropped', { p0: dropCount })}`}
        </span>
        {noFaces && !needsEyes && (
          <span className="hint" title="点「运行人脸模型」当场对当前两张图做人脸检测与眼点；模型未装会提示去「设置 → 下载中心 → 人脸与选片」">
            未检出人脸 · 点右侧「运行人脸模型」当场检测
          </span>
        )}
        <div className="cmp-actions">
          {(noFaces && !needsEyes) || needsEyes || Boolean(refItem || candItem) ? (
            <button
              className="btn sm"
              onClick={() => void refreshEyes()}
              disabled={eyeBusy || (!refItem && !candItem)}
              title="用本地 SCRFD + 表情模型对当前照片重新检测/补算真实眼点与表情（切换表情模型后点这里重算；需先装人脸模型）"
            >
              {eyeBusy ? '运行中…' : noFaces && !needsEyes ? '运行人脸模型' : needsEyes ? '补算眼位' : '重算表情'}
            </button>
          ) : null}
          <button
            className={`btn sm${showFaces ? ' primary' : ''}`}
            onClick={() => setShowFaces((v) => !v)}
            title={i18n.t('kProFacesTip')}
          >
            {i18n.t('kProFaces')}
          </button>
          <button
            className={`btn sm${showClip ? ' primary' : ''}`}
            onClick={() => setShowClip((v) => !v)}
            title={i18n.t('kProClipTip')}
          >
            {i18n.t('kProClip')}
          </button>
          <button className="btn sm" onClick={() => setView(RESET)} title={i18n.t('kProResetTip')}>
            {i18n.t('kProReset')}
          </button>
          <button className="btn sm danger" onClick={close} title={i18n.t('kProClose')}>
            <IconClose size={13} /> {i18n.t('kProClose')}
          </button>
        </div>
      </div>

      <div className="cmp-body pp-body">
        {refItem && (
          <div className="pp-side">
            <Pane
              item={refItem}
              role={i18n.t('kProRef')}
              view={view}
              setView={setView}
              faces={refFaces}
              showFaces={showFaces}
              showClip={showClip}
              badge={decided[refItem.id] === 'keep' ? i18n.t('kProKeptBadge') : undefined}
            />
            <div className="cmp-meta">
              <div className="cmp-info">
                <b title={refItem.title}>{refItem.title}</b>
                <span>
                  {refItem.width}×{refItem.height}
                </span>
              </div>
            </div>
          </div>
        )}
        <div className="pp-side">
          {candItem && (
            <>
              <Pane
                item={candItem}
                role={i18n.t('kProCand')}
                view={view}
                setView={setView}
                faces={candFaces ?? []}
                showFaces={showFaces}
                showClip={showClip}
                badge={
                  candBadge === 'keep'
                    ? i18n.t('kProKeptBadge')
                    : candBadge === 'drop'
                      ? i18n.t('kProDroppedBadge')
                      : undefined
                }
              />
              <div className="cmp-meta">
                <div className="cmp-info">
                  <b title={candItem.title}>{candItem.title}</b>
                  <span>
                    {candItem.width}×{candItem.height}
                    {showFaces && candFaces && candFaces.length === 0 ? ` · ${i18n.t('kProNoFace')}` : ''}
                  </span>
                </div>
                <div className="pp-actions">
                  <button className="btn sm" onClick={() => step(candIdx, -1)} title={i18n.t('kProPrevTip')}>
                    {i18n.t('kProPrev')}
                  </button>
                  <button className="btn sm" onClick={() => step(candIdx, 1)} title={i18n.t('kProNextTip')}>
                    {i18n.t('kProNext')}
                  </button>
                  <button className="btn sm" onClick={setAsRef} title={i18n.t('kProSetRefTip')}>
                    {i18n.t('kProSetRef')}
                  </button>
                  <button
                    className="btn sm danger"
                    onClick={() => void decide('drop')}
                    disabled={busy}
                    title={i18n.t('kProDropTip')}
                  >
                    <IconTrash size={13} /> {i18n.t('kProDrop')}
                  </button>
                  <button
                    className="btn sm primary"
                    onClick={() => void decide('keep')}
                    disabled={busy}
                    title={i18n.t('kProKeepTip')}
                  >
                    <IconHeart size={13} /> {i18n.t('kProKeep')}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      <div className="pp-foot">{i18n.t('kProHint')}</div>
    </div>
  );
}