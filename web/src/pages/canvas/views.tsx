/**
 * 画布节点视图：图片卡 / 便签 / 形状 / 链接卡，以及拖动、缩放这两个通用手势。
 *
 * 从 CanvasBoard.tsx 里拆出来：这些组件只关心「一个节点怎么画、怎么拖」，
 * 不关心画布的选中集、手势状态机和持久化，原样搬家不改变行为。
 */
import { memo, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { ImageItem } from '../../types';
import i18n from '../../i18n';
import { IconArrowUpRight, IconClose, IconLink, IconPencil } from '../../components/Icons';
import {
  shapePolygon,
  type CanvasCard,
  type CanvasLink,
  type CanvasNote,
  type CanvasNoteShape,
  type CanvasShape,
  type CanvasShapeKind,
} from '../../lib/canvas-board';
import { embedUrl } from './geometry';

/** 节点拖拽：拖动期间只改本地偏移，松手才写回文档，避免每帧都触发持久化 */
export function useNodeDrag(x: number, y: number, zoom: number, onCommit: (x: number, y: number) => void) {
  const [off, setOff] = useState({ dx: 0, dy: 0 });
  const down = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('textarea,button,a,input,iframe')) return;
    e.stopPropagation();
    const sx = e.clientX;
    const sy = e.clientY;
    let dx = 0;
    let dy = 0;
    const move = (ev: PointerEvent) => {
      dx = (ev.clientX - sx) / zoom;
      dy = (ev.clientY - sy) / zoom;
      setOff({ dx, dy });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setOff({ dx: 0, dy: 0 });
      if (dx || dy) onCommit(x + dx, y + dy);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  return { off, down };
}

/** 节点缩放手柄：拖动期间只改本地尺寸，松手才写回文档 */
export function useNodeResize(
  w: number,
  h: number,
  zoom: number,
  onCommit: (w: number, h: number) => void,
  minW = 80,
  minH = 60
) {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const down = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const sx = e.clientX;
    const sy = e.clientY;
    let nw = w;
    let nh = h;
    const move = (ev: PointerEvent) => {
      nw = Math.max(minW, w + (ev.clientX - sx) / zoom);
      nh = Math.max(minH, h + (ev.clientY - sy) / zoom);
      setSize({ w: Math.round(nw), h: Math.round(nh) });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setSize(null);
      if (Math.round(nw) !== Math.round(w) || Math.round(nh) !== Math.round(h)) {
        onCommit(Math.round(nw), Math.round(nh));
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  return { size: size ?? { w, h }, down };
}

export const NOTE_COLORS = ['#f5e6a8', '#cfd8f7', '#d8f0d0', '#f7d6e0', '#e7d9ff', '#ffe0c2', '#ffffff', '#262633'];
export const NOTE_TEXT_COLORS = ['#241f16', '#5b5340', '#8a1f2d', '#1f3d8a', '#1f6b3a', '#ffffff'];
export const NOTE_FONT_SIZES = [12, 14, 16, 20, 24];
export const NOTE_SHAPES: CanvasNoteShape[] = ['rect', 'rounded', 'ellipse'];

export function NoteView({
  note,
  zoom,
  onMove,
  onChange,
  onDelete,
  onStyle,
}: {
  note: CanvasNote;
  zoom: number;
  onMove: (id: string, x: number, y: number) => void;
  onChange: (id: string, patch: Partial<CanvasNote>) => void;
  onDelete: (id: string) => void;
  onStyle: (id: string) => void;
}) {
  const { off, down } = useNodeDrag(note.x, note.y, zoom, (x, y) => onMove(note.id, x, y));
  const { size, down: resizeDown } = useNodeResize(note.w, note.h, zoom, (w, h) =>
    onChange(note.id, { w, h })
  );
  const radius = note.noteShape === 'ellipse' ? '50%' : note.noteShape === 'rect' ? 4 : 10;
  return (
    <div
      className="cv-note"
      style={{
        left: note.x + off.dx,
        top: note.y + off.dy,
        width: size.w,
        height: size.h,
        background: note.color,
        borderRadius: radius,
      }}
    >
      {/* 文本域会吃掉指针事件，必须单独给一条可拖动的标题栏 */}
      <div className="cv-note-head" onPointerDown={down} title={i18n.t('k7c3f1c4e')}>
        <span className="cv-note-grip" />
        <span className="cv-note-actions">
          <button
            type="button"
            className="cv-note-style-btn"
            data-style-toggle="note"
            title={i18n.t('k7c3f1c59')}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onStyle(note.id)}
          >
            Aa
          </button>
          <button
            type="button"
            className="cv-node-del inline"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onDelete(note.id)}
            title={i18n.t('k7c3f1a37')}
          >
            <IconClose size={11} />
          </button>
        </span>
      </div>
      <textarea
        value={note.text}
        placeholder={i18n.t('k7c3f1c01')}
        style={{ color: note.textColor, fontSize: note.fontSize }}
        onChange={(e) => onChange(note.id, { text: e.target.value.slice(0, 4000) })}
        onPointerDown={(e) => e.stopPropagation()}
      />
      <span className="cv-resize" onPointerDown={resizeDown} title={i18n.t('k7c3f1c4f')} />
    </div>
  );
}

export const SHAPE_COLORS = ['#7c6cf0', '#ff4d8d', '#34c88a', '#f5a623', '#4aa8ff', '#e04f4f'];
export const SHAPE_LABEL_KEYS: Record<CanvasShapeKind, string> = {
  rect: 'k7c3f1c51',
  ellipse: 'k7c3f1c52',
  triangle: 'k7c3f1c53',
  diamond: 'k7c3f1c54',
  pentagon: 'k7c3f1c55',
  hexagon: 'k7c3f1c56',
  star: 'k7c3f1c57',
  parallelogram: 'k7c3f1c58',
};

/** 形状图形：SVG 预览与画布共用，preserveAspectRatio=none 让形状跟着节点拉伸 */
export function ShapeGlyph({ kind, filled }: { kind: CanvasShapeKind; filled?: boolean }) {
  const fill = filled ? 'currentColor' : 'none';
  const fillOpacity = filled ? 0.14 : undefined;
  if (kind === 'ellipse') {
    return <ellipse cx={50} cy={50} rx={47} ry={47} fill={fill} fillOpacity={fillOpacity} stroke="currentColor" strokeWidth={3} vectorEffect="non-scaling-stroke" />;
  }
  if (kind === 'rect') {
    return <rect x={2} y={2} width={96} height={96} rx={9} fill={fill} fillOpacity={fillOpacity} stroke="currentColor" strokeWidth={3} vectorEffect="non-scaling-stroke" />;
  }
  const pts = shapePolygon(kind) || [];
  return (
    <polygon
      points={pts.map((p) => p.join(',')).join(' ')}
      fill={fill}
      fillOpacity={fillOpacity}
      stroke="currentColor"
      strokeWidth={3}
      strokeLinejoin="round"
      vectorEffect="non-scaling-stroke"
    />
  );
}

export function ShapeView({
  shape,
  zoom,
  onMove,
  onChange,
  onDelete,
  onStyle,
}: {
  shape: CanvasShape;
  zoom: number;
  onMove: (id: string, x: number, y: number) => void;
  onChange: (id: string, patch: Partial<CanvasShape>) => void;
  onDelete: (id: string) => void;
  onStyle: (id: string) => void;
}) {
  const { off, down } = useNodeDrag(shape.x, shape.y, zoom, (x, y) => onMove(shape.id, x, y));
  const { size, down: resizeDown } = useNodeResize(
    shape.w,
    shape.h,
    zoom,
    (w, h) => onChange(shape.id, { w, h }),
    40,
    40
  );
  return (
    <div
      className={`cv-shape ${shape.shape}`}
      style={{ left: shape.x + off.dx, top: shape.y + off.dy, width: size.w, height: size.h }}
      onPointerDown={down}
      onDoubleClick={() => onStyle(shape.id)}
      title={i18n.t('k7c3f1c02')}
    >
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <g style={{ color: shape.color }}>
          <ShapeGlyph kind={shape.shape} filled />
        </g>
      </svg>
      <button
        type="button"
        className="cv-shape-toggle"
        data-style-toggle="shape"
        title={i18n.t('k7c3f1c59')}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => onStyle(shape.id)}
      >
        <IconPencil size={11} />
      </button>
      <button
        type="button"
        className="cv-node-del"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => onDelete(shape.id)}
        title={i18n.t('k7c3f1a37')}
      >
        <IconClose size={11} />
      </button>
      <span className="cv-resize" onPointerDown={resizeDown} title={i18n.t('k7c3f1c4f')} />
    </div>
  );
}

export function LinkView({
  link,
  zoom,
  onMove,
  onDelete,
}: {
  link: CanvasLink;
  zoom: number;
  onMove: (id: string, x: number, y: number) => void;
  onDelete: (id: string) => void;
}) {
  const { off, down } = useNodeDrag(link.x, link.y, zoom, (x, y) => onMove(link.id, x, y));
  const embed = embedUrl(link.url);
  let host = link.url;
  try {
    host = new URL(link.url).hostname.replace(/^www\./, '');
  } catch {
    /* 保留原串 */
  }
  return (
    <div
      className="cv-link"
      style={{ left: link.x + off.dx, top: link.y + off.dy, width: link.w, height: link.h }}
    >
      <div className="cv-link-head" onPointerDown={down}>
        <IconLink size={12} />
        <span>{link.title || host}</span>
        <a href={link.url} target="_blank" rel="noreferrer" title={link.url}>
          <IconArrowUpRight size={12} />
        </a>
        <button type="button" className="cv-node-del inline" onClick={() => onDelete(link.id)}>
          <IconClose size={11} />
        </button>
      </div>
      {embed ? (
        <iframe src={embed} title={link.title || host} allowFullScreen loading="lazy" />
      ) : (
        <div className="cv-link-body">
          <b>{link.title || host}</b>
          <span>{link.url}</span>
        </div>
      )}
    </div>
  );
}

export const CardView = memo(function CardView({
  card,
  item,
  selected,
  offset,
  overrideW,
  onPointerDown,
  onResizeDown,
  onOpen,
}: {
  card: CanvasCard;
  item?: ImageItem;
  selected: boolean;
  /** 拖动中的临时位移（世界坐标） */
  offset?: { dx: number; dy: number };
  /** 缩放中的临时宽度（世界坐标） */
  overrideW?: number;
  onPointerDown: (e: ReactPointerEvent, card: CanvasCard) => void;
  onResizeDown: (e: ReactPointerEvent, card: CanvasCard) => void;
  onOpen: (id: number) => void;
}) {
  const w = overrideW ?? card.w;
  const h = overrideW ? Math.max(40, Math.round(overrideW * (card.h / card.w))) : card.h;
  return (
    <div
      className={`cv-card${selected ? ' selected' : ''}`}
      style={{
        left: card.x,
        top: card.y,
        width: w,
        height: h,
        transform: offset ? `translate(${offset.dx}px, ${offset.dy}px)` : undefined,
        zIndex: selected ? 5 : 1,
      }}
      onPointerDown={(e) => onPointerDown(e, card)}
      onDoubleClick={() => onOpen(card.id)}
      title={item?.title || ''}
    >
      {item ? (
        <img src={item.thumbUrl} alt={item.title} draggable={false} loading="lazy" decoding="async" />
      ) : (
        <span className="cv-card-ph" />
      )}
      <span className="cv-card-name">{item?.title || ''}</span>
      <span className="cv-resize" onPointerDown={(e) => onResizeDown(e, card)} />
    </div>
  );
});
