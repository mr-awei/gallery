/**
 * 「找相似」悬浮面板：覆盖在图片区右侧，不挤占信息栏。
 * 拉取与防抖仍在 Lightbox 里（它要跟着当前图变化），这里只负责显示和回调。
 */
import type { ImageItem } from '../../types';
import i18n from '../../i18n';
import { IconClose } from '../Icons';

export default function SimilarPanel({
  open,
  minCos,
  items,
  loading,
  error,
  onMinCos,
  onClose,
  onOpen,
}: {
  open: boolean;
  minCos: number;
  items: ImageItem[];
  loading: boolean;
  error: string;
  onMinCos: (v: number) => void;
  onClose: () => void;
  onOpen: (item: ImageItem) => void;
}) {
  if (!open) return null;
  return (
    <div className="lb-sim-panel" onClick={(e) => e.stopPropagation()}>
      <div className="lb-sim-head">
        <b>找相似</b>
        <input
          type="range"
          min={0.8}
          max={0.98}
          step={0.01}
          value={minCos}
          style={{ flex: 1 }}
          onChange={(e) => onMinCos(Number(e.target.value))}
        />
        <span style={{ fontSize: 12, color: 'var(--muted)', whiteSpace: 'nowrap' }}>
          ≥ {(minCos * 100).toFixed(0)}%
        </span>
        <button
          className="btn sm ghost"
          aria-label={i18n.t('k1cce8c40')}
          title={i18n.t('kb15d9127')}
          onClick={onClose}
        >
          <IconClose size={14} />
        </button>
      </div>
      <div className="lb-sim-grid">
        {loading && <span className="lb-sim-empty">搜索中…</span>}
        {!loading && error && <span className="lb-sim-empty" style={{ color: 'var(--err, #e5484d)' }}>{error}</span>}
        {!loading && !error && !items.length && (
          <span className="lb-sim-empty">该阈值下没有相似图片，把滑杆往左调低试试</span>
        )}
        {!loading &&
          items.map((it) => (
            <button
              key={it.id}
              className="lb-sim-item"
              title={`${it.title} · ${it.width}×${it.height}`}
              onClick={() => onOpen(it)}
            >
              <img src={it.thumbUrl} alt={it.title} loading="lazy" />
              <span className="lb-sim-cos">{(it.cos! * 100).toFixed(1)}%</span>
            </button>
          ))}
      </div>
    </div>
  );
}
