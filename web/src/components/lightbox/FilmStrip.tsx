/**
 * 灯箱底部胶片条。
 *
 * 拆出来的原因：这一块有自己的一套「缩略图回退、附近窗口、横向滚轮」逻辑，
 * 和主图舞台互不相干；放在 Lightbox 里只会让那个组件每次渲染都多出几十行 JSX。
 */
import { useState, type ReactNode, type RefObject } from 'react';
import type { ImageItem } from '../../types';
import { BASE } from '../../api';
import { previewHoverProps } from '../../lib/preview-prefetch';
import i18n from '../../i18n';
import { IconFile, IconFilm, IconMusic } from '../Icons';

/**
 * 缩略图条的一格。
 * 以前只给 image/gif 渲染 <img>：RAW / 设计稿明明有内嵌 JPEG 缩略图，却整条只显示 📄。
 * 现在「有画面」的类型都加载缩略图；后端还没生成时带 retry=1 补一次，
 * 两次都失败才回退文件图标，避免 404 破图。
 */
function LbThumb({ item, fallback }: { item: ImageItem; fallback: ReactNode }) {
  const [stage, setStage] = useState(0);
  if (stage >= 2) return <>{fallback}</>;
  const sep = item.thumbUrl.includes('?') ? '&' : '?';
  const src = stage
    ? `${BASE}${item.thumbUrl}${sep}retry=1&grt=${item.id}`
    : `${BASE}${item.thumbUrl}`;
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      // 底部胶片条只做导航，别跟主图抢带宽/连接
      ref={(el) => {
        if (el) el.setAttribute('fetchpriority', 'low');
      }}
      draggable={false}
      onError={() => setStage((s) => s + 1)}
    />
  );
}

export default function FilmStrip({
  items,
  strip,
  from,
  to,
  index,
  stripRef,
  onIndex,
}: {
  items: ImageItem[];
  /** 只渲染当前附近的一段（几百张时不全量上 DOM） */
  strip: ImageItem[];
  from: number;
  to: number;
  index: number;
  stripRef: RefObject<HTMLDivElement>;
  onIndex: (index: number) => void;
}) {
  return (
    <div
      className="lightbox-thumbs"
      ref={stripRef}
      onClick={(e) => e.stopPropagation()}
      // 条子是横向滚动的：竖向滚轮顺手翻成横向（触控板横向滑动则原样跟随）。
      // 这里不翻页，翻页只发生在图片舞台上（见 Lightbox 的 wheel 处理器）
      onWheel={(e) => {
        const el = e.currentTarget;
        if (el.scrollWidth <= el.clientWidth) return;
        const raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        el.scrollLeft += e.deltaMode === 1 ? raw * 40 : raw;
      }}
    >
      {strip.map((it, i) => {
        const kind = it.mediaKind || 'image';
        const glyph =
          kind === 'video' ? (
            <IconFilm size={18} />
          ) : kind === 'audio' ? (
            <IconMusic size={18} />
          ) : kind === 'font' ? (
            <span className="lb-thumb-aa">Aa</span>
          ) : (
            <IconFile size={18} />
          );
        // RAW / 设计稿 / 书签都有真实缩略图；视频取过封面帧（coverTs）同样有画面
        const hasBitmap =
          kind === 'image' ||
          kind === 'gif' ||
          kind === 'raw' ||
          kind === 'design' ||
          kind === 'bookmark' ||
          it.coverTs > 0;
        return (
          <button
            key={it.id}
            data-thumb={it.id}
            className={`lb-thumb${from + i === index ? ' on' : ''}`}
            title={it.title}
            // 胶片条上停一下就把这张的 1920 预览取好，点过去基本是命中
            {...previewHoverProps(it)}
            onClick={() => onIndex(from + i)}
          >
            {hasBitmap ? (
              <LbThumb item={it} fallback={<span className="lb-thumb-glyph">{glyph}</span>} />
            ) : (
              <span className="lb-thumb-glyph">{glyph}</span>
            )}
          </button>
        );
      })}
      {to - from < items.length && (
        <span className="lb-thumb-more" title={i18n.t('ka281efcf', { p0: items.length })}>
          共 {items.length} 张
        </span>
      )}
    </div>
  );
}
