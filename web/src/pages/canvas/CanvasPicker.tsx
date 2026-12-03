/**
 * 画布右侧素材抽屉：复用图库接口，点一下加到画布中心，也可以按住拖到指定位置。
 */
import { useEffect, useRef, useState } from 'react';
import { api, quiet } from '../../api';
import type { ImageItem } from '../../types';
import { DEFAULT_FILTERS } from '../../lib/route';
import i18n from '../../i18n';
import { IconClose, IconSearch } from '../../components/Icons';

export default function CanvasPicker({
  chosen,
  onPick,
  onDragStart,
  onClose,
}: {
  chosen: Set<number>;
  onPick: (item: ImageItem) => void;
  /** 按住拖到画布上，可精确决定落点 */
  onDragStart: (item: ImageItem) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const [list, setList] = useState<ImageItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    const timer = window.setTimeout(
      () => {
        setLoading(true);
        api
          .images({ ...DEFAULT_FILTERS, q: q.trim() }, 1, 60)
          .then((r) => {
            if (seq !== seqRef.current) return;
            setList(r.items);
            setTotal(r.total);
            setPage(1);
          })
          .catch(quiet)
          .finally(() => {
            if (seq === seqRef.current) setLoading(false);
          });
      },
      q ? 260 : 0
    );
    return () => window.clearTimeout(timer);
  }, [q]);

  const more = () => {
    const next = page + 1;
    setLoading(true);
    api
      .images({ ...DEFAULT_FILTERS, q: q.trim() }, next, 60)
      .then((r) => {
        setList((prev) => [...prev, ...r.items]);
        setTotal(r.total);
        setPage(next);
      })
      .catch(quiet)
      .finally(() => setLoading(false));
  };

  return (
    <aside className="cv-picker">
      <header>
        <b>{i18n.t('k7c3f1a30')}</b>
        <button type="button" className="cv-icon-btn" onClick={onClose} title={i18n.t('kb15d9127')}>
          <IconClose size={14} />
        </button>
      </header>
      <label className="cv-picker-search">
        <IconSearch size={14} />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={i18n.t('k7c3f1a3f')}
          autoFocus
        />
      </label>
      <div className="cv-picker-grid">
        {list.map((it) => (
          <button
            type="button"
            key={it.id}
            className={chosen.has(it.id) ? 'on' : ''}
            draggable
            onDragStart={(e) => {
              onDragStart(it);
              e.dataTransfer.effectAllowed = 'copy';
              e.dataTransfer.setData('text/plain', String(it.id));
            }}
            onClick={() => onPick(it)}
            title={it.title}
          >
            <img src={it.thumbUrl} alt="" loading="lazy" decoding="async" />
          </button>
        ))}
      </div>
      {loading && <div className="cv-picker-note">{i18n.t('k7c3f1a3e')}</div>}
      {!loading && list.length < total && (
        <button type="button" className="btn sm cv-picker-more" onClick={more}>
          {i18n.t('k7c3f1a41')}
        </button>
      )}
      {!loading && !list.length && <div className="cv-picker-note">{i18n.t('k7c3f1a40')}</div>}
    </aside>
  );
}
